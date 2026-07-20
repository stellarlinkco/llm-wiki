import { createHash } from "node:crypto";
import { MaintenancePlanError } from "../domain/errors.js";
import { parseMarkdown } from "../domain/markdown.js";
import type {
  BundleSnapshot,
  NormalizedWikiOrganizationPolicy,
  WikiBlueprint,
  WikiBlueprintBacklogItem,
  WikiBlueprintPage,
  WikiBlueprintRelationship,
  WikiInitDescriptor,
  WikiOrganizationPolicy,
} from "../domain/types.js";
import { documentAt, documentOutputPath } from "./bundle-documents.js";

export function resolveEvidencePaths(snapshot: BundleSnapshot, requested: string[] | undefined): string[] {
  const paths = requested ?? availableEvidencePaths(snapshot);
  const normalized = [...new Set(paths)].sort((left, right) => left.localeCompare(right));
  normalized.forEach((path) => {
    validateEvidencePath(snapshot, path);
  });
  return normalized;
}

export function normalizeOrganizationPolicy(
  policy: WikiOrganizationPolicy | undefined,
): NormalizedWikiOrganizationPolicy {
  const allowedConceptPrefixes = normalizeConceptPrefixes(policy?.allowedConceptPrefixes);
  const maxConceptPathDepth = normalizePositiveSafeInteger(policy?.maxConceptPathDepth, 8, "maxConceptPathDepth");
  const maxPages = normalizePositiveSafeInteger(policy?.maxPages, 50, "maxPages");
  const requiredTopics = normalizeRequiredTopics(policy?.requiredTopics);
  const catalog = policy?.catalog === undefined ? undefined : normalizeCatalogPolicy(policy.catalog);
  return {
    allowedConceptPrefixes,
    maxConceptPathDepth,
    maxPages,
    requiredTopics,
    ...(catalog === undefined ? {} : { catalog }),
  };
}

export function normalizeBlueprint(
  snapshot: BundleSnapshot,
  evidencePaths: string[],
  organization: NormalizedWikiOrganizationPolicy,
  value: unknown,
): WikiBlueprint {
  const payload = blueprintPayload(value);
  const pages = payload.pages.map((page) => normalizeBlueprintPage(page, evidencePaths, organization));
  validateBlueprintPages(pages, organization);
  const pagePaths = new Set(pages.map((page) => page.path));
  const relationships = payload.relationships.map((relationship) =>
    normalizeBlueprintRelationship(relationship, evidencePaths, pagePaths, snapshot),
  );
  const backlog = payload.backlog.map((item) => normalizeBacklogItem(item, evidencePaths));
  validateRequiredTopics(organization.requiredTopics, pages, backlog);
  return {
    version: 1,
    baseRevision: snapshot.revision,
    evidencePaths: [...evidencePaths],
    organization,
    pages: pages.sort((left, right) => left.path.localeCompare(right.path)),
    relationships: relationships.sort(compareRelationships),
    backlog: backlog.sort((left, right) => left.topic.localeCompare(right.topic)),
  };
}

export function initDescriptorForBlueprint(
  snapshot: BundleSnapshot,
  blueprint: WikiBlueprint | undefined,
  evidencePaths: string[],
): WikiInitDescriptor {
  if (blueprint?.baseRevision !== snapshot.revision) {
    throw new MaintenancePlanError("invalid_blueprint", "Init maintenance planning requires a current Wiki Blueprint.");
  }
  const organization = normalizeOrganizationPolicy(blueprint.organization);
  const normalized = normalizeBlueprint(snapshot, evidencePaths, organization, blueprint);
  return descriptorWithDigest({
    version: 1,
    blueprintBaseRevision: normalized.baseRevision,
    evidencePaths: normalized.evidencePaths,
    organization: normalized.organization,
    pages: normalized.pages.map(({ path, title, description, type, tags, evidencePaths: pageEvidencePaths }) => ({
      path,
      title,
      description,
      type,
      tags,
      evidencePaths: pageEvidencePaths,
    })),
    relationships: normalized.relationships.map(({ from, to }) => ({ from, to })),
  });
}

export function validateInitDescriptor(snapshot: BundleSnapshot, value: unknown): WikiInitDescriptor {
  const input = validDescriptorInput(snapshot, value);
  const organization = normalizeOrganizationPolicy(input.organization as WikiOrganizationPolicy | undefined);
  const evidencePaths = resolveEvidencePaths(snapshot, input.evidencePaths.map(String));
  const pages = normalizeDescriptorPages(input.pages, evidencePaths, organization);
  const relationships = normalizeDescriptorRelationships(input.relationships, pages, snapshot);
  const descriptor = {
    version: 1 as const,
    blueprintBaseRevision: input.blueprintBaseRevision,
    evidencePaths,
    organization,
    pages,
    relationships,
  };
  if (input.blueprintDigest !== descriptorDigest(descriptor)) {
    throw new MaintenancePlanError("invalid_plan", "Init maintenance descriptor identity does not match its contents.");
  }
  return { ...descriptor, blueprintDigest: input.blueprintDigest };
}

function availableEvidencePaths(snapshot: BundleSnapshot): string[] {
  return snapshot.documents
    .map((document) => document.path)
    .filter((path) => path.startsWith("sources/") || path.startsWith("references/"));
}

function validateEvidencePath(snapshot: BundleSnapshot, path: string): void {
  if (!path.startsWith("sources/") && !path.startsWith("references/")) {
    throw new MaintenancePlanError("invalid_evidence", `Maintenance evidence path is unavailable: '${path}'.`);
  }
  if (documentAt(snapshot, path) === undefined) {
    throw new MaintenancePlanError("invalid_evidence", `Maintenance evidence path is unavailable: '${path}'.`);
  }
}

function normalizeConceptPrefixes(value: string[] | undefined): string[] {
  const prefixes = [...new Set(value ?? ["concepts/"])].sort();
  if (prefixes.length === 0 || prefixes.some((path) => !path.startsWith("concepts/"))) {
    throw new MaintenancePlanError("invalid_policy", "Wiki concept prefixes must be canonical concepts/ paths.");
  }
  return prefixes;
}

function normalizePositiveSafeInteger(value: number | undefined, fallback: number, name: string): number {
  const normalized = value ?? fallback;
  if (!Number.isSafeInteger(normalized) || normalized < 1) {
    throw new MaintenancePlanError("invalid_policy", `Wiki ${name} must be a positive safe integer.`);
  }
  return normalized;
}

function normalizeRequiredTopics(value: string[] | undefined): string[] {
  return [...new Set(value ?? [])]
    .map((topic) => topic.trim())
    .filter((topic) => topic !== "")
    .sort();
}

function normalizeCatalogPolicy(catalog: NonNullable<WikiOrganizationPolicy["catalog"]>) {
  if (catalog.title.trim() === "") {
    throw new MaintenancePlanError("invalid_policy", "Wiki catalog title is required.");
  }
  if (catalog.entryPointPath !== undefined && documentOutputPath(catalog.entryPointPath, "concepts") === undefined) {
    throw new MaintenancePlanError("invalid_policy", "Wiki catalog entryPointPath must be canonical concepts/*.md.");
  }
  return {
    title: catalog.title.trim(),
    ...(catalog.description === undefined ? {} : { description: catalog.description }),
    ...(catalog.entryPointPath === undefined ? {} : { entryPointPath: catalog.entryPointPath }),
  };
}

function blueprintPayload(value: unknown): { pages: unknown[]; relationships: unknown[]; backlog: unknown[] } {
  const payload = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  if (
    !isRecord(payload) ||
    !Array.isArray(payload.pages) ||
    !Array.isArray(payload.relationships) ||
    !Array.isArray(payload.backlog)
  ) {
    throw new MaintenancePlanError(
      "invalid_blueprint",
      "Wiki discovery response must include pages, relationships, and backlog arrays.",
    );
  }
  return { pages: payload.pages, relationships: payload.relationships, backlog: payload.backlog };
}

function normalizeBlueprintPage(
  value: unknown,
  availableEvidence: string[],
  organization: NormalizedWikiOrganizationPolicy,
): WikiBlueprintPage {
  if (!isBlueprintPageInput(value)) {
    throw new MaintenancePlanError("invalid_blueprint", "Wiki Blueprint page has invalid fields.");
  }
  const path = validatedBlueprintPagePath(value.path, organization);
  const evidencePaths = normalizeBlueprintEvidence(
    value.evidencePaths,
    availableEvidence,
    `Wiki Blueprint page '${path}'`,
  );
  if (evidencePaths.length === 0) {
    throw new MaintenancePlanError("invalid_evidence", `Wiki Blueprint page '${path}' requires evidence.`);
  }
  if (value.type.trim() === "" || value.type === "Source Document") {
    throw new MaintenancePlanError("invalid_blueprint", "Wiki Blueprint page type is invalid.");
  }
  return {
    path,
    title: value.title.trim(),
    description: value.description.trim(),
    type: value.type.trim(),
    tags: Array.isArray(value.tags) ? normalizeStrings(value.tags) : [],
    evidencePaths,
    reason: value.reason.trim(),
  };
}

function isBlueprintPageInput(
  value: unknown,
): value is Record<string, unknown> & Record<"path" | "title" | "description" | "type" | "reason", string> {
  return (
    isRecord(value) &&
    typeof value.path === "string" &&
    typeof value.title === "string" &&
    typeof value.description === "string" &&
    typeof value.type === "string" &&
    typeof value.reason === "string"
  );
}

function validatedBlueprintPagePath(path: string, organization: NormalizedWikiOrganizationPolicy): string {
  const normalized = documentOutputPath(path, "concepts");
  if (
    normalized === undefined ||
    !organization.allowedConceptPrefixes.some((prefix) => normalized.startsWith(prefix))
  ) {
    throw new MaintenancePlanError("invalid_blueprint", "Wiki Blueprint page path is unavailable.");
  }
  if (normalized.split("/").length - 1 > organization.maxConceptPathDepth) {
    throw new MaintenancePlanError("invalid_blueprint", "Wiki Blueprint page exceeds maxConceptPathDepth.");
  }
  return normalized;
}

function validateBlueprintPages(pages: WikiBlueprintPage[], organization: NormalizedWikiOrganizationPolicy): void {
  if (pages.length > organization.maxPages) {
    throw new MaintenancePlanError("blueprint_budget_exceeded", "Wiki Blueprint exceeds maxPages.");
  }
  const paths = pages.map((page) => page.path);
  if (new Set(paths).size !== paths.length) {
    throw new MaintenancePlanError("invalid_blueprint", "Wiki Blueprint duplicates a page path.");
  }
  if (organization.catalog?.entryPointPath !== undefined && !paths.includes(organization.catalog.entryPointPath)) {
    throw new MaintenancePlanError("invalid_blueprint", "Wiki catalog entry point must be a Blueprint page.");
  }
}

function normalizeBlueprintRelationship(
  value: unknown,
  availableEvidence: string[],
  pagePaths: ReadonlySet<string>,
  snapshot: BundleSnapshot,
): WikiBlueprintRelationship {
  if (!isRelationshipInput(value)) {
    throw new MaintenancePlanError("invalid_blueprint", "Wiki Blueprint relationship has invalid fields.");
  }
  const endpoints = relationshipEndpoints(value.from, value.to, pagePaths, snapshot, "invalid_blueprint");
  return {
    from: endpoints.from,
    to: endpoints.to,
    meaning: value.meaning.trim(),
    evidencePaths: normalizeBlueprintEvidence(value.evidencePaths, availableEvidence, "Wiki Blueprint relationship"),
  };
}

function isRelationshipInput(
  value: unknown,
): value is Record<string, unknown> & Record<"from" | "to" | "meaning", string> {
  return (
    isRecord(value) &&
    typeof value.from === "string" &&
    typeof value.to === "string" &&
    typeof value.meaning === "string"
  );
}

function relationshipEndpoints(
  fromValue: string,
  toValue: string,
  pagePaths: ReadonlySet<string>,
  snapshot: BundleSnapshot,
  code: "invalid_blueprint" | "invalid_plan",
): { from: string; to: string } {
  const from = documentOutputPath(fromValue, "concepts");
  const to = documentOutputPath(toValue, "concepts");
  if (
    from === undefined ||
    to === undefined ||
    from === to ||
    !pagePaths.has(from) ||
    !(pagePaths.has(to) || isExistingConcept(snapshot, to))
  ) {
    throw new MaintenancePlanError(
      code,
      code === "invalid_plan"
        ? "Init descriptor relationship is invalid."
        : "Wiki Blueprint relationship endpoints are invalid.",
    );
  }
  return { from, to };
}

function isExistingConcept(snapshot: BundleSnapshot, path: string): boolean {
  const document = documentAt(snapshot, path);
  if (document === undefined) return false;
  const type = parseMarkdown(document.content).frontmatter.type;
  return typeof type === "string" && type.trim() !== "" && type !== "Source Document";
}

function normalizeBacklogItem(value: unknown, availableEvidence: string[]): WikiBlueprintBacklogItem {
  if (!isRecord(value) || typeof value.topic !== "string" || typeof value.reason !== "string") {
    throw new MaintenancePlanError("invalid_blueprint", "Wiki Blueprint backlog item has invalid fields.");
  }
  return {
    topic: value.topic.trim(),
    reason: value.reason.trim(),
    evidencePaths: normalizeBlueprintEvidence(value.evidencePaths, availableEvidence, "Wiki Blueprint backlog"),
  };
}

function normalizeBlueprintEvidence(value: unknown, available: string[], context: string): string[] {
  const evidence = Array.isArray(value) ? normalizeStrings(value) : [];
  if (evidence.some((path) => !available.includes(path))) {
    throw new MaintenancePlanError("invalid_evidence", `${context} cites unavailable evidence.`);
  }
  return evidence;
}

function normalizeStrings(values: unknown[]): string[] {
  return [...new Set(values.map(String))].sort((left, right) => left.localeCompare(right));
}

function validateRequiredTopics(
  requiredTopics: string[],
  pages: WikiBlueprintPage[],
  backlog: WikiBlueprintBacklogItem[],
): void {
  const covered = new Set([...pages.map((page) => page.title), ...backlog.map((item) => item.topic)]);
  const missing = requiredTopics.filter((topic) => !covered.has(topic));
  if (missing.length > 0) {
    throw new MaintenancePlanError("invalid_blueprint", `Wiki Blueprint omits required topics: ${missing.join(", ")}.`);
  }
}

function compareRelationships(left: WikiBlueprintRelationship, right: WikiBlueprintRelationship): number {
  return `${left.from}\u0000${left.to}`.localeCompare(`${right.from}\u0000${right.to}`);
}

function validDescriptorInput(
  snapshot: BundleSnapshot,
  value: unknown,
): Record<string, unknown> & {
  blueprintDigest: string;
  blueprintBaseRevision: string;
  evidencePaths: unknown[];
  pages: unknown[];
  relationships: unknown[];
} {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    typeof value.blueprintDigest !== "string" ||
    value.blueprintBaseRevision !== snapshot.revision ||
    !Array.isArray(value.evidencePaths) ||
    !Array.isArray(value.pages) ||
    !Array.isArray(value.relationships)
  ) {
    throw new MaintenancePlanError("invalid_plan", "Init maintenance plan has an invalid descriptor.");
  }
  return value as Record<string, unknown> & {
    blueprintDigest: string;
    blueprintBaseRevision: string;
    evidencePaths: unknown[];
    pages: unknown[];
    relationships: unknown[];
  };
}

function normalizeDescriptorPages(
  value: unknown[],
  evidencePaths: string[],
  organization: NormalizedWikiOrganizationPolicy,
): WikiInitDescriptor["pages"] {
  const paths = new Set<string>();
  const pages = value.map((page) => normalizeDescriptorPage(page, evidencePaths, organization, paths));
  if (pages.length > organization.maxPages) {
    throw new MaintenancePlanError("invalid_plan", "Init descriptor exceeds maxPages.");
  }
  if (organization.catalog?.entryPointPath !== undefined && !paths.has(organization.catalog.entryPointPath)) {
    throw new MaintenancePlanError("invalid_plan", "Init descriptor catalog entry point is unavailable.");
  }
  return pages;
}

function normalizeDescriptorPage(
  value: unknown,
  evidencePaths: string[],
  organization: NormalizedWikiOrganizationPolicy,
  paths: Set<string>,
): WikiInitDescriptor["pages"][number] {
  if (!isDescriptorPageInput(value)) {
    throw new MaintenancePlanError("invalid_plan", "Init descriptor page is invalid.");
  }
  const path = validatedBlueprintPagePath(value.path, organization);
  if (paths.has(path)) throw new MaintenancePlanError("invalid_plan", "Init descriptor page is invalid.");
  paths.add(path);
  return {
    path,
    title: value.title.trim(),
    description: value.description.trim(),
    type: value.type.trim(),
    tags: normalizeStrings(value.tags),
    evidencePaths: normalizeBlueprintEvidence(value.evidencePaths, evidencePaths, "Init descriptor page"),
  };
}

function isDescriptorPageInput(value: unknown): value is Record<string, unknown> &
  Record<"path" | "title" | "description" | "type", string> & {
    tags: unknown[];
    evidencePaths: unknown[];
  } {
  return (
    isRecord(value) &&
    typeof value.path === "string" &&
    typeof value.title === "string" &&
    typeof value.description === "string" &&
    typeof value.type === "string" &&
    Array.isArray(value.tags) &&
    Array.isArray(value.evidencePaths)
  );
}

function normalizeDescriptorRelationships(
  value: unknown[],
  pages: WikiInitDescriptor["pages"],
  snapshot: BundleSnapshot,
): { from: string; to: string }[] {
  const paths = new Set(pages.map((page) => page.path));
  return value.map((relationship) => {
    if (!isRecord(relationship) || typeof relationship.from !== "string" || typeof relationship.to !== "string") {
      throw new MaintenancePlanError("invalid_plan", "Init descriptor relationship is invalid.");
    }
    return relationshipEndpoints(relationship.from, relationship.to, paths, snapshot, "invalid_plan");
  });
}

function descriptorWithDigest(value: Omit<WikiInitDescriptor, "blueprintDigest">): WikiInitDescriptor {
  return { ...value, blueprintDigest: descriptorDigest(value) };
}

function descriptorDigest(value: Omit<WikiInitDescriptor, "blueprintDigest">): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort((left, right) => left.localeCompare(right))
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
