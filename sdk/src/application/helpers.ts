import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type {
  ChangeSet,
  ChangeWarning,
  ParserSourceInput,
  SynthesizeOptions,
  SourceObservation,
  WriteConceptOptions,
} from "../domain/types.js";
import { ConfigurationError, ParserError, errorMessage } from "../domain/errors.js";

export function emptyChangeSet(operation: ChangeSet["operation"]): ChangeSet {
  return {
    operation,
    created: [],
    updated: [],
    deleted: [],
    stale: [],
    reviewRequired: [],
    skipped: [],
    failed: [],
    warnings: [],
  };
}

export interface SourceWriteOptions {
  identity?: string;
  metadata?: Record<string, unknown>;
  resource?: string;
}

export function incompleteSnapshotWarning(scope: string): ChangeWarning {
  return {
    path: scope,
    code: "incomplete_snapshot",
    message: "syncSources requires completeSnapshot: true before reconciling a scope.",
  };
}

export function invalidSourceIdentityFailure(scope: string) {
  return { path: scope, code: "invalid_source_identity", error: "Source identity is required." };
}

export function duplicateSourceIdentityFailure(scope: string, identity: string) {
  return {
    path: scope,
    code: "duplicate_source_identity",
    error: `Source identity '${identity}' appears more than once.`,
  };
}

interface NormalizedSourceObservation {
  identity: string;
  sourceId: string;
  input: string | ParserSourceInput;
  options: { metadata: Record<string, unknown>; resource?: string };
}

export function normalizeSourceObservation(
  observation: SourceObservation,
  scope: string,
): NormalizedSourceObservation | undefined {
  const externalIdentity = observation.identity.trim();
  if (externalIdentity === "") {
    return undefined;
  }
  const identity = scopedSourceIdentity(scope, externalIdentity);
  return {
    identity,
    sourceId: sha256(identity),
    input: observation.input,
    options: {
      metadata: {
        source_scope: scope,
        ...(observation.observedAt === undefined ? {} : { observed_at: observation.observedAt }),
      },
      ...(observation.resource === undefined ? {} : { resource: observation.resource }),
    },
  };
}

function scopedSourceIdentity(scope: string, identity: string): string {
  return `${scope}\u0000${identity}`;
}

export function extractSitemapLocations(content: string): string[] {
  const locations: string[] = [];
  for (const match of content.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)) {
    const candidate = decodeXmlText(match[1] ?? "");
    try {
      locations.push(new URL(candidate).toString());
    } catch {
      continue;
    }
  }
  return [...new Set(locations)];
}

function decodeXmlText(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

export function conceptsFromSynthesis(value: unknown): WriteConceptOptions[] {
  const payload = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  if (!isRecord(payload) || !Array.isArray(payload.concepts)) {
    throw new ConfigurationError("Synthesis response must include a concepts array.");
  }
  return payload.concepts.map((item) => toWriteConceptOptions(item));
}

function toWriteConceptOptions(item: unknown): WriteConceptOptions {
  validateConceptItem(item);
  const concept: WriteConceptOptions = {
    path: item.path,
    title: item.title,
    body: item.body,
  };
  if (typeof item.description === "string") concept.description = item.description;
  if (Array.isArray(item.tags)) concept.tags = item.tags.map(String);
  if (Array.isArray(item.sourcePaths)) concept.sourcePaths = item.sourcePaths.map(String);
  if (typeof item.type === "string" && item.type.trim() !== "") concept.type = item.type.trim();
  if (isRecord(item.frontmatter)) concept.frontmatter = item.frontmatter;
  return concept;
}

function validateConceptItem(item: unknown): asserts item is Record<string, unknown> & {
  path: string;
  title: string;
  body: string;
} {
  if (
    !isRecord(item) ||
    typeof item.path !== "string" ||
    typeof item.title !== "string" ||
    typeof item.body !== "string"
  ) {
    throw new ConfigurationError("Each synthesized concept requires path, title, and body.");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function sha256Base64EncodedBytes(content: Uint8Array): string {
  const hash = createHash("sha256");
  const bytes = Buffer.isBuffer(content)
    ? content
    : Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  const completeLength = bytes.byteLength - (bytes.byteLength % 3);
  const chunkSize = 48 * 1024;

  for (let offset = 0; offset < completeLength; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, completeLength);
    hash.update(bytes.subarray(offset, end).toString("base64"));
  }

  if (completeLength < bytes.byteLength) {
    hash.update(bytes.subarray(completeLength).toString("base64"));
  }

  return hash.digest("hex");
}

export function toParserInput(input: string | ParserSourceInput): string | ParserSourceInput {
  if (typeof input !== "string") {
    return input.kind === "file" ? { ...input, path: resolve(input.path) } : input;
  }
  if (hasUrlScheme(input)) {
    return { kind: "url", url: input };
  }
  return resolve(input);
}

export function sourceIdentity(input: string | ParserSourceInput): string {
  if (typeof input === "string") {
    return input;
  }
  if (input.kind === "file") {
    return input.path;
  }
  if (input.kind === "url") {
    return input.url;
  }
  if (input.kind === "buffer" && input.path !== undefined) {
    return resolve(input.path);
  }
  if (input.title !== undefined) {
    return input.title;
  }
  return input.kind === "text"
    ? `${input.kind}:${sha256(input.text)}`
    : `${input.kind}:${sha256Base64EncodedBytes(input.buffer)}`;
}

export function failurePath(input: string | ParserSourceInput, identity: string, resource: string): string {
  return typeof input !== "string" && input.kind === "url" ? resource : identity;
}

function hasUrlScheme(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
}

export function synthesisSystemContent(options: SynthesizeOptions, defaultPrompt: string): string {
  return options.outputSchema === undefined
    ? (options.systemPrompt ?? defaultPrompt)
    : `${options.outputSchema}\n\n${options.systemPrompt ?? defaultPrompt}`;
}

export function synthesisWriteFrontmatter(existed: boolean, concept: WriteConceptOptions): Record<string, unknown> {
  return existed ? { generated_by: "llm-wiki-sdk" } : { ...concept.frontmatter, generated_by: "llm-wiki-sdk" };
}

function sanitizeResourceUrl(value: string): string {
  const url = new URL(value);
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.toString();
}

function safeSanitizeResourceUrl(value: string): string {
  try {
    return sanitizeResourceUrl(value);
  } catch {
    const schemeEnd = value.indexOf("://");
    if (schemeEnd === -1) {
      return stripQueryAndFragment(value);
    }
    const prefix = value.slice(0, schemeEnd + 3);
    const rest = value.slice(schemeEnd + 3);
    const slash = rest.indexOf("/");
    const authority = slash === -1 ? rest : rest.slice(0, slash);
    const path = slash === -1 ? "" : rest.slice(slash);
    const at = authority.lastIndexOf("@");
    const redacted = at === -1 ? rest : `${authority.slice(at + 1)}${path}`;
    return `${prefix}${stripQueryAndFragment(redacted)}`;
  }
}

function stripQueryAndFragment(value: string): string {
  return value.slice(
    0,
    Math.min(...["?", "#"].map((delimiter) => value.indexOf(delimiter)).filter((index) => index >= 0), value.length),
  );
}

export function changeFailure(path: string, error: unknown) {
  if (error instanceof ParserError) {
    return { path, error: error.message, code: error.code, source: sanitizeFailureSource(error.source) };
  }
  return { path, error: errorMessage(error) };
}

function sanitizeFailureSource(source: { path?: string; url?: string; contentType?: string }) {
  return {
    ...(source.path === undefined
      ? {}
      : { path: hasUrlScheme(source.path) ? safeSanitizeResourceUrl(source.path) : source.path }),
    ...(source.url === undefined
      ? {}
      : { url: hasUrlScheme(source.url) ? safeSanitizeResourceUrl(source.url) : source.url }),
    ...(source.contentType === undefined ? {} : { contentType: source.contentType }),
  };
}
