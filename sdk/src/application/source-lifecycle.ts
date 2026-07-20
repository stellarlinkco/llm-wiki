import { createHash } from "node:crypto";
import { basename } from "node:path";
import type {
  BundleDocument,
  BundleSnapshot,
  ChangeSet,
  ConceptDocument,
  IngestOptions,
  OkfFrontmatter,
  ParsedSource,
  SourceObservation,
  SourceParser,
} from "../domain/types.js";
import { ConfigurationError } from "../domain/errors.js";
import { extractSourceDependencies, parseMarkdown, serializeMarkdown } from "../domain/markdown.js";
import {
  changeFailure,
  failurePath,
  normalizeSourceObservation,
  sourceIdentity,
  toParserInput,
  type SourceWriteOptions,
} from "./helpers.js";
import { documentAt, hasControlCharacter, readConcepts } from "./bundle-documents.js";

export function normalizeScope(scope: string): string | undefined {
  const normalized = scope.trim();
  return normalized === "" || hasControlCharacter(normalized) ? undefined : normalized;
}

export function isIso8601Timestamp(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

interface NormalizedObservation {
  identity: string;
  sourceId: string;
  input: IngestOptions["path"];
  metadata: Record<string, unknown>;
  resource?: string;
}

export function normalizeObservation(source: SourceObservation, scope: string): NormalizedObservation | undefined {
  const normalized = normalizeSourceObservation(source, scope);
  if (normalized === undefined) return undefined;
  return {
    identity: normalized.identity,
    sourceId: normalized.sourceId,
    input: normalized.input,
    metadata: {
      ...normalized.options.metadata,
      source_managed_scope: "true",
      observed_at: source.observedAt ?? new Date().toISOString(),
    },
    ...(normalized.options.resource === undefined ? {} : { resource: normalized.options.resource }),
  };
}

interface PreparedSource {
  outputPath: string;
  document: string | undefined;
  materialChanged: boolean;
}

export async function prepareSourceWriteFromSnapshot(
  parser: SourceParser,
  snapshot: BundleSnapshot,
  options: IngestOptions,
  writeOptions: SourceWriteOptions | undefined,
  existingPath: string | undefined,
  changeSet: ChangeSet,
  pendingPaths: ReadonlySet<string> = new Set(),
): Promise<PreparedSource | undefined> {
  const request = sourceRequest(options, writeOptions);
  const parsed = await parseSource(parser, request.input, request.identity, request.resource, changeSet);
  if (parsed === undefined) return undefined;
  return serializeSourceRequest(snapshot, request, existingPath, parsed, changeSet, pendingPaths);
}

interface SourceRequest {
  input: IngestOptions["path"];
  identity: string;
  resource: string;
  metadata: Record<string, unknown> | undefined;
}

function sourceRequest(options: IngestOptions, writeOptions: SourceWriteOptions | undefined): SourceRequest {
  const input = toParserInput(options.path);
  return {
    input,
    identity: writeOptions?.identity ?? sourceIdentity(input),
    resource: writeOptions?.resource ?? resourceForInput(input),
    metadata: writeOptions?.metadata,
  };
}

function serializeSourceRequest(
  snapshot: BundleSnapshot,
  request: SourceRequest,
  existingPath: string | undefined,
  parsed: ParsedSource,
  changeSet: ChangeSet,
  pendingPaths: ReadonlySet<string>,
): PreparedSource {
  const outputPath =
    existingPath ?? sourceOutputPath(snapshot, request.identity, request.resource, changeSet, pendingPaths);
  const existing = documentAt(snapshot, outputPath);
  const existingParsed = existing === undefined ? undefined : parseMarkdown(existing.content);
  const frontmatter = sourceFrontmatter(
    existingParsed?.frontmatter ?? {},
    parsed,
    request.identity,
    request.resource,
    request.metadata,
  );
  return {
    outputPath,
    document: sourceDocumentIfChanged(existingParsed, frontmatter, parsed.body),
    materialChanged: sourceMaterialChanged(existingParsed, frontmatter),
  };
}

async function parseSource(
  parser: SourceParser,
  input: IngestOptions["path"],
  identity: string,
  resource: string,
  changeSet: ChangeSet,
): Promise<ParsedSource | undefined> {
  try {
    return await parser.parse(input);
  } catch (error) {
    changeSet.failed.push(changeFailure(failurePath(input, identity, resource), error));
    return undefined;
  }
}

function sourceDocumentIfChanged(
  existing: ReturnType<typeof parseMarkdown> | undefined,
  frontmatter: OkfFrontmatter,
  body: string,
): string | undefined {
  if (existing !== undefined && sourceIsUnchanged(existing, frontmatter, body)) return undefined;
  return serializeMarkdown({ ...frontmatter, timestamp: new Date().toISOString() }, body);
}

function sourceMaterialChanged(
  existing: ReturnType<typeof parseMarkdown> | undefined,
  frontmatter: OkfFrontmatter,
): boolean {
  return existing !== undefined && sourceRevisionHashForExisting(existing) !== frontmatter.source_revision_hash;
}

function sourceRevisionHashForExisting(existing: ReturnType<typeof parseMarkdown>): string {
  if (typeof existing.frontmatter.source_revision_hash === "string") return existing.frontmatter.source_revision_hash;
  const resource = typeof existing.frontmatter.resource === "string" ? existing.frontmatter.resource : "";
  const contentHash =
    typeof existing.frontmatter.content_hash === "string" ? existing.frontmatter.content_hash : hash(existing.body);
  return sourceRevisionHash(resource, contentHash);
}

function sourceIsUnchanged(
  existing: ReturnType<typeof parseMarkdown>,
  frontmatter: OkfFrontmatter,
  body: string,
): boolean {
  const stableExisting = { ...existing.frontmatter };
  delete stableExisting.timestamp;
  delete stableExisting.observed_at;
  const stableNext = { ...frontmatter };
  delete stableNext.timestamp;
  delete stableNext.observed_at;
  return (
    existing.body.trimEnd() === body.trimEnd() &&
    existing.frontmatter.content_hash === frontmatter.content_hash &&
    JSON.stringify(stableExisting) === JSON.stringify(stableNext)
  );
}

function sourceFrontmatter(
  existing: Record<string, unknown>,
  parsed: ParsedSource,
  identity: string,
  resource: string,
  metadata: Record<string, unknown> | undefined,
): OkfFrontmatter {
  return {
    type: "Source Document",
    ...existing,
    ...safeMetadata(parsed.metadata),
    ...safeLifecycleMetadata(metadata),
    title: parsed.title,
    description: parsed.description,
    resource: sanitizeResource(resource),
    tags: Array.isArray(existing.tags) ? existing.tags.map(String) : [],
    source_id: hash(identity),
    content_hash: hash(parsed.body),
    source_revision_hash: sourceRevisionHash(resource, hash(parsed.body)),
  };
}

function sourceRevisionHash(resource: string, contentHash: string): string {
  return hash(JSON.stringify({ resource: sanitizeResource(resource), contentHash }));
}

function safeMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  const reserved = new Set([
    "type",
    "title",
    "description",
    "resource",
    "tags",
    "timestamp",
    "source_id",
    "source_managed_scope",
    "content_hash",
    "source_revision_hash",
  ]);
  return Object.fromEntries(
    Object.entries(metadata ?? {})
      .filter(([key]) => !reserved.has(key))
      .flatMap(([key, value]) => {
        const sanitized = sanitizeMetadataValue(value);
        return sanitized === undefined ? [] : [[key, sanitized]];
      }),
  );
}

function safeLifecycleMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  const publicMetadata = safeMetadata(metadata);
  return {
    ...publicMetadata,
    ...(metadata?.source_scope === undefined ? {} : { source_scope: metadata.source_scope }),
    ...(metadata?.source_managed_scope === undefined ? {} : { source_managed_scope: metadata.source_managed_scope }),
    ...(metadata?.observed_at === undefined ? {} : { observed_at: metadata.observed_at }),
  };
}

function sanitizeMetadataValue(value: unknown): unknown {
  if (typeof value === "string") return sanitizeMetadataString(value);
  if (Array.isArray(value)) return value.map((item) => String(sanitizeMetadataValue(item)));
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null || value === undefined) return undefined;
  return JSON.stringify(sanitizeMetadataJson(value));
}

function sanitizeMetadataJson(value: unknown): unknown {
  if (typeof value === "string") return sanitizeMetadataString(value);
  if (Array.isArray(value)) return value.map(sanitizeMetadataJson);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, nested]) => {
        const sanitized = sanitizeMetadataJson(nested);
        return sanitized === undefined ? [] : [[key, sanitized]];
      }),
    );
  }
  return value;
}

function sanitizeMetadataString(value: string): string {
  return isPublicUrl(value) ? sanitizeResource(value) : value;
}

function isPublicUrl(value: string): boolean {
  return /^(?:https?:)?\/\//i.test(value);
}

function sourceOutputPath(
  snapshot: BundleSnapshot,
  identity: string,
  resource: string,
  changeSet: ChangeSet,
  pendingPaths: ReadonlySet<string>,
): string {
  const slug = boundedSlug(slugify(basename(resource.replace(/[?#].*$/, "")).replace(/\.[^.]+$/, "")), identity);
  const base = `sources/${slug === "index" || slug === "log" ? `source-${slug}` : slug || "source"}.md`;
  const identityHash = hash(identity);
  for (let length = 0; length <= identityHash.length; length += 12) {
    const candidate = candidateSourcePath(base, identityHash, length);
    if (isAvailableSourcePath(snapshot, candidate, pendingPaths)) {
      if (length > 0) warnSourceOutputCollision(changeSet, candidate, base);
      return candidate;
    }
    if (hasSourceIdentity(snapshot, candidate, identityHash)) return candidate;
  }
  throw new ConfigurationError(`Unable to allocate a source output path for '${resource}'.`);
}

function candidateSourcePath(base: string, identityHash: string, length: number): string {
  return length === 0 ? base : base.replace(/\.md$/, `-${identityHash.slice(0, length)}.md`);
}

function isAvailableSourcePath(
  snapshot: BundleSnapshot,
  candidate: string,
  pendingPaths: ReadonlySet<string>,
): boolean {
  return documentAt(snapshot, candidate) === undefined && !pendingPaths.has(candidate);
}

function warnSourceOutputCollision(changeSet: ChangeSet, candidate: string, base: string): void {
  changeSet.warnings.push({
    path: candidate,
    code: "source_output_collision",
    message: `Source output path '${base}' is already managed by another source identity.`,
  });
}

function hasSourceIdentity(snapshot: BundleSnapshot, candidate: string, identityHash: string): boolean {
  const existing = documentAt(snapshot, candidate);
  return existing !== undefined && parseMarkdown(existing.content).frontmatter.source_id === identityHash;
}

export function reviewWritesForSources(
  snapshot: BundleSnapshot,
  sourcePaths: string[],
  changeSet: ChangeSet,
): BundleDocument[] {
  const changed = new Set(sourcePaths);
  const writes: BundleDocument[] = [];
  for (const concept of readConcepts(snapshot)) {
    if (concept.frontmatter.type === "Source Document" || concept.frontmatter.stale === "true") continue;
    const matching = extractSourceDependencies(concept.path, concept.frontmatter, concept.body)
      .map((dependency) => dependency.path)
      .filter((sourcePath) => changed.has(sourcePath));
    if (matching.length === 0) continue;
    const priorReviewPaths = arrayOfStrings(concept.frontmatter.review_required_source_paths);
    const reviewPaths = [...new Set([...priorReviewPaths, ...matching])].sort();
    if (concept.frontmatter.review_required === "true" && arraysEqual(priorReviewPaths, reviewPaths)) continue;
    writes.push({
      path: concept.path,
      content: serializeMarkdown(
        {
          ...concept.frontmatter,
          review_required: true,
          review_required_at: new Date().toISOString(),
          review_required_reason: "source_changed",
          review_required_source_paths: reviewPaths,
        },
        concept.body,
      ),
    });
    changeSet.reviewRequired.push(concept.path);
  }
  return writes;
}

function arraysEqual(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function staleWritesForSource(
  snapshot: BundleSnapshot,
  sourcePath: string,
  changeSet: ChangeSet,
): BundleDocument[] {
  return staleWritesForSources(snapshot, [sourcePath], changeSet);
}

export function staleWritesForSources(
  snapshot: BundleSnapshot,
  sourcePaths: string[],
  changeSet: ChangeSet,
): BundleDocument[] {
  const removed = new Set(sourcePaths);
  const writes: BundleDocument[] = [];
  for (const concept of readConcepts(snapshot)) {
    if (concept.frontmatter.type === "Source Document") continue;
    const matching = sourcePaths.filter((sourcePath) => dependsOnSource(concept, sourcePath));
    if (matching.length === 0) continue;
    const existingStalePaths = arrayOfStrings(concept.frontmatter.stale_source_paths);
    const remainingReviewPaths = arrayOfStrings(concept.frontmatter.review_required_source_paths)
      .filter((path) => !removed.has(path))
      .sort();
    const stalePaths = [
      ...new Set([
        ...extractSourceDependencies(concept.path, concept.frontmatter, concept.body).map(
          (dependency) => dependency.path,
        ),
        ...existingStalePaths,
        ...matching,
      ]),
    ]
      .filter((path) => removed.has(path) || existingStalePaths.includes(path))
      .sort();
    writes.push({
      path: concept.path,
      content: serializeMarkdown(
        {
          ...concept.frontmatter,
          stale: true,
          stale_at: new Date().toISOString(),
          stale_reason: "source_removed",
          stale_source_paths: stalePaths,
          ...(remainingReviewPaths.length === 0
            ? {
                review_required: undefined,
                review_required_at: undefined,
                review_required_reason: undefined,
                review_required_source_paths: undefined,
              }
            : {
                review_required: true,
                review_required_source_paths: remainingReviewPaths,
              }),
        },
        concept.body,
      ),
    });
    changeSet.stale.push(concept.path);
  }
  return writes;
}

function dependsOnSource(concept: ConceptDocument, sourcePath: string): boolean {
  return extractSourceDependencies(concept.path, concept.frontmatter, concept.body).some(
    (dependency) => dependency.path === sourcePath,
  );
}

export function listManagedSources(snapshot: BundleSnapshot, scope: string): ConceptDocument[] {
  return readConcepts(snapshot).filter(
    (document) =>
      document.path.startsWith("sources/") &&
      document.frontmatter.type === "Source Document" &&
      document.frontmatter.source_scope === scope &&
      document.frontmatter.source_managed_scope === "true",
  );
}

export function findManagedSource(
  snapshot: BundleSnapshot,
  scope: string,
  sourceId: string,
): ConceptDocument | undefined {
  return listManagedSources(snapshot, scope).find((source) => source.frontmatter.source_id === sourceId);
}

function arrayOfStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "source" : slug;
}

function boundedSlug(slug: string, identity: string): string {
  const maxSlugLength = 180;
  if (slug.length <= maxSlugLength) return slug;
  return `${slug.slice(0, maxSlugLength - 13).replace(/-+$/g, "")}-${hash(identity).slice(0, 12)}`;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function resourceForInput(input: IngestOptions["path"]): string {
  if (typeof input === "string") return basename(input);
  if (input.kind === "url") return sanitizeResource(input.url);
  if (input.kind === "file") return basename(input.path);
  return input.title ?? "source";
}

function sanitizeResource(resource: string): string {
  try {
    const url = new URL(resource.startsWith("//") ? `https:${resource}` : resource);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return resource.startsWith("//") ? url.toString().replace(/^https:/, "") : url.toString();
  } catch {
    const scheme = /^([a-z][a-z0-9+.-]*:\/\/)/i.exec(resource)?.[1] ?? "";
    const remainder = scheme === "" ? resource : resource.slice(scheme.length);
    const redactedAuthority = remainder.slice(remainder.lastIndexOf("@") + 1);
    return `${scheme}${redactedAuthority.replace(/([?#]).*$/, "")}`;
  }
}
