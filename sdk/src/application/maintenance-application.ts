import {
  bundleLinksRelativeToDocument,
  parseMarkdown,
  serializeMarkdown,
  toOkfFrontmatter,
} from "../domain/markdown.js";
import type {
  BundleDocument,
  BundleSnapshot,
  ChangeSet,
  MaintenanceActionResult,
  MaintenanceChange,
  MaintenanceChangeAction,
  OkfFrontmatter,
  WikiInitDescriptor,
  WriteConceptOptions,
} from "../domain/types.js";
import { documentAt, readConcepts } from "./bundle-documents.js";
import { emptyChangeSet } from "./helpers.js";
import { buildProgressiveIndexFiles, reconcileCatalog } from "./index-catalog.js";
import { collectGuardedUpdateFailures, mergeWriteConceptFrontmatter } from "./okf-write-guards.js";

export interface PreparedApplication {
  changes: ChangeSet;
  actions: MaintenanceActionResult[];
  writes: BundleDocument[];
  deletes: string[];
  catalogConflicts: string[];
}

type PreparedChange =
  | { kind: "skip"; action: MaintenanceActionResult }
  | { kind: "failure"; failure: { path: string; code: string; error: string }; action: MaintenanceActionResult }
  | { kind: "write"; document: BundleDocument; created: boolean; action: MaintenanceActionResult };

const LIFECYCLE_KEYS = [
  "stale",
  "stale_at",
  "stale_reason",
  "stale_source_paths",
  "review_required",
  "review_required_at",
  "review_required_reason",
  "review_required_source_paths",
];

const TARGET_FAILURE_MESSAGES: Record<string, (path: string) => string> = {
  concept_exists: (path) => `Concept '${path}' already exists.`,
  concept_missing: (path) => `Concept '${path}' does not exist.`,
  document_type_mismatch: (path) => `Concept '${path}' is a source document.`,
  review_resolution_stale: (path) => `Concept '${path}' is stale and cannot resolve review.`,
  review_not_required: (path) => `Concept '${path}' is not review-required.`,
  review_evidence_incomplete: (path) => `Concept '${path}' requires all pending review evidence.`,
  stale_not_required: (path) => `Concept '${path}' is not stale.`,
  lifecycle_state_mutation_forbidden: (path) =>
    `Concept '${path}' lifecycle state may only change through an explicit resolution action.`,
};

export function prepareApplication(
  snapshot: BundleSnapshot,
  plan: { changes: MaintenanceChange[]; initDescriptor?: WikiInitDescriptor },
): PreparedApplication {
  const changes = emptyChangeSet("maintain");
  const actions: MaintenanceActionResult[] = [];
  const writes: BundleDocument[] = [];
  for (const change of plan.changes) {
    const prepared = prepareChange(snapshot, change);
    actions.push(prepared.action);
    collectPreparedChange(changes, writes, prepared);
  }
  if (plan.initDescriptor !== undefined && changes.failed.length > 0) {
    return rejectedInitApplication(changes, actions);
  }
  return applyCatalogReconciliation(snapshot, plan.initDescriptor, changes, actions, writes);
}

export function rejectPreparedWrites(prepared: PreparedApplication, code: string, error: string): void {
  const rejected = prepared.actions.filter((action) => action.status === "applied");
  prepared.actions = prepared.actions.map((action) =>
    action.status === "applied" ? { ...action, status: "rejected", code, message: error } : action,
  );
  prepared.changes.created = [];
  prepared.changes.updated = [];
  prepared.changes.deleted = [];
  rejected.forEach((action) => {
    prepared.changes.failed.push({ path: action.path, code, error });
  });
}

export function projectSnapshot(snapshot: BundleSnapshot, writes: BundleDocument[], deletes: string[]): BundleSnapshot {
  const documents = new Map(snapshot.documents.map((document) => [document.path, document]));
  deletes.forEach((path) => documents.delete(path));
  writes.forEach((document) => documents.set(document.path, document));
  return { ...snapshot, documents: [...documents.values()].sort((left, right) => left.path.localeCompare(right.path)) };
}

function collectPreparedChange(changes: ChangeSet, writes: BundleDocument[], prepared: PreparedChange): void {
  if (prepared.kind === "skip") {
    changes.skipped.push(prepared.action.path);
    return;
  }
  if (prepared.kind === "failure") {
    changes.failed.push(prepared.failure);
    return;
  }
  writes.push(prepared.document);
  (prepared.created ? changes.created : changes.updated).push(prepared.document.path);
}

function applyCatalogReconciliation(
  snapshot: BundleSnapshot,
  descriptor: WikiInitDescriptor | undefined,
  changes: ChangeSet,
  actions: MaintenanceActionResult[],
  writes: BundleDocument[],
): PreparedApplication {
  if (descriptor === undefined) return preparedApplication(changes, actions, writes, [], []);
  const reconciliation = reconcileInitCatalog(snapshot, writes, descriptor);
  if (reconciliation === undefined) return preparedApplication(changes, actions, writes, [], []);
  if (reconciliation.conflicts.length > 0) {
    return rejectedCatalogReconciliation(changes, actions, reconciliation.conflicts);
  }
  writes.push(...reconciliation.writes);
  changes.deleted.push(...reconciliation.deletes);
  return preparedApplication(changes, actions, writes, reconciliation.deletes, reconciliation.conflicts);
}

function preparedApplication(
  changes: ChangeSet,
  actions: MaintenanceActionResult[],
  writes: BundleDocument[],
  deletes: string[],
  catalogConflicts: string[],
): PreparedApplication {
  return { changes, actions, writes, deletes, catalogConflicts };
}

function rejectedInitApplication(changes: ChangeSet, actions: MaintenanceActionResult[]): PreparedApplication {
  const error = "Blueprint init cannot complete because an authorized page was rejected.";
  const rejectedActions = actions.map((action) =>
    action.status === "applied"
      ? { ...action, status: "rejected" as const, code: "init_page_rejected", message: error }
      : action,
  );
  changes.created = [];
  changes.updated = [];
  return { changes, actions: rejectedActions, writes: [], deletes: [], catalogConflicts: [] };
}

function rejectedCatalogReconciliation(
  changes: ChangeSet,
  actions: MaintenanceActionResult[],
  conflicts: string[],
): PreparedApplication {
  const error = "Blueprint init cannot complete because its required catalog collides with an unowned index.";
  changes.failed.push(...conflicts.map((path) => ({ path, code: "unowned_catalog_conflict", error })));
  const rejectedActions = actions.map((action) =>
    action.status === "applied"
      ? { ...action, status: "rejected" as const, code: "unowned_catalog_conflict", message: error }
      : action,
  );
  changes.created = [];
  changes.updated = [];
  return { changes, actions: rejectedActions, writes: [], deletes: [], catalogConflicts: conflicts };
}

function prepareChange(snapshot: BundleSnapshot, change: MaintenanceChange): PreparedChange {
  if (change.action === "skip") return skippedChange(change.path, change.action, undefined);
  const existing = documentAt(snapshot, change.path);
  const targetFailureCode = targetFailureCodeFor(existing, change);
  if (targetFailureCode !== undefined) return targetFailure(change, targetFailureCode);
  const lifecycleFailure = lifecycleActionFailure(existing, change);
  if (lifecycleFailure !== undefined) return targetFailure(change, lifecycleFailure);
  return serializeChange(existing, change);
}

function targetFailureCodeFor(existing: BundleDocument | undefined, change: MaintenanceChange): string | undefined {
  if (change.action !== "create" && existing === undefined) return "concept_missing";
  if (change.action === "create" && existing !== undefined) return "concept_exists";
  if (existing !== undefined && parseMarkdown(existing.content).frontmatter.type === "Source Document") {
    return "document_type_mismatch";
  }
  return undefined;
}

function lifecycleActionFailure(existing: BundleDocument | undefined, change: MaintenanceChange): string | undefined {
  if (existing === undefined) return undefined;
  const frontmatter = parseMarkdown(existing.content).frontmatter;
  const requested = change.frontmatter ?? {};
  if (mutatesLifecycleWithoutResolution(change, requested)) return "lifecycle_state_mutation_forbidden";
  if (change.action === "resolveReview") return reviewResolutionFailure(frontmatter, requested, change.evidencePaths);
  if (change.action === "resolveStale") return staleResolutionFailure(frontmatter, change.evidencePaths);
  return undefined;
}

function mutatesLifecycleWithoutResolution(change: MaintenanceChange, requested: Record<string, unknown>): boolean {
  return (
    change.action !== "resolveReview" &&
    change.action !== "resolveStale" &&
    LIFECYCLE_KEYS.some((key) => Object.hasOwn(requested, key))
  );
}

function reviewResolutionFailure(
  frontmatter: Record<string, unknown>,
  requested: Record<string, unknown>,
  evidencePaths: string[],
): string | undefined {
  if (includesStaleLifecycleKey(requested)) return "lifecycle_state_mutation_forbidden";
  if (frontmatter.stale === "true") return "review_resolution_stale";
  if (frontmatter.review_required !== "true") return "review_not_required";
  return hasPendingEvidence(frontmatter.review_required_source_paths, evidencePaths)
    ? "review_evidence_incomplete"
    : undefined;
}

function staleResolutionFailure(frontmatter: Record<string, unknown>, evidencePaths: string[]): string | undefined {
  if (frontmatter.stale !== "true") return "stale_not_required";
  return hasPendingEvidence(frontmatter.review_required_source_paths, evidencePaths)
    ? "review_evidence_incomplete"
    : undefined;
}

function includesStaleLifecycleKey(frontmatter: Record<string, unknown>): boolean {
  return Object.keys(frontmatter).some((key) => key === "stale" || key.startsWith("stale_"));
}

function hasPendingEvidence(value: unknown, evidencePaths: string[]): boolean {
  return Array.isArray(value) && value.map(String).some((path) => !evidencePaths.includes(path));
}

function targetFailure(change: MaintenanceChange, code: string): PreparedChange {
  const message = TARGET_FAILURE_MESSAGES[code]?.(change.path) ?? "Maintenance target is invalid.";
  return {
    kind: "failure",
    failure: { path: change.path, code, error: message },
    action: { action: change.action, path: change.path, status: "rejected", code, message },
  };
}

function serializeChange(existing: BundleDocument | undefined, change: MaintenanceChange): PreparedChange {
  const write = toWriteOptions(change);
  write.body = bundleLinksRelativeToDocument(write.body, change.path);
  const existingDocument = existing === undefined ? undefined : parseMarkdown(existing.content);
  const previous =
    existingDocument === undefined ? { type: write.type ?? "Concept" } : toOkfFrontmatter(existingDocument.frontmatter);
  const prospective = mergeWriteConceptFrontmatter(previous, write, "1970-01-01T00:00:00.000Z");
  const guardFailure = guardedFailure(existingDocument, prospective, write);
  if (guardFailure !== undefined) return targetFailure(change, guardFailure);
  const resolvedProspective = clearLifecycleMetadata(prospective, change.action);
  if (existingDocument !== undefined && documentContentIsUnchanged(existingDocument, resolvedProspective, write.body)) {
    return skippedChange(change.path, change.action, "unchanged");
  }
  const frontmatter = clearLifecycleMetadata(
    mergeWriteConceptFrontmatter(previous, write, new Date().toISOString()),
    change.action,
  );
  return {
    kind: "write",
    document: { path: change.path, content: serializeMarkdown(frontmatter, write.body) },
    created: existing === undefined,
    action: { action: change.action, path: change.path, status: "applied" },
  };
}

function guardedFailure(
  existing: ReturnType<typeof parseMarkdown> | undefined,
  frontmatter: Record<string, unknown>,
  write: WriteConceptOptions,
): string | undefined {
  if (existing === undefined) return undefined;
  const failures = collectGuardedUpdateFailures(
    existing.frontmatter,
    existing.body,
    frontmatter,
    write.body,
    write,
  ).filter((failure) => !(write.frontmatter?.review_required === false && failure.includes("review_required")));
  return failures.length === 0 ? undefined : "guarded_update_rejected";
}

function skippedChange(path: string, action: MaintenanceChangeAction, code: string | undefined): PreparedChange {
  return {
    kind: "skip",
    action: { action, path, status: "skipped", ...(code === undefined ? {} : { code }) },
  };
}

function documentContentIsUnchanged(
  existing: ReturnType<typeof parseMarkdown>,
  prospectiveFrontmatter: Record<string, unknown>,
  body: string,
): boolean {
  const previous = { ...existing.frontmatter };
  delete previous.timestamp;
  const next = { ...prospectiveFrontmatter };
  delete next.timestamp;
  return existing.body.trimEnd() === body.trimEnd() && stableStringify(previous) === stableStringify(next);
}

function toWriteOptions(change: MaintenanceChange): WriteConceptOptions {
  return {
    path: change.path,
    title: change.title ?? "",
    body: change.body ?? "",
    ...(change.description === undefined ? {} : { description: change.description }),
    ...(change.type === undefined ? {} : { type: change.type }),
    ...(change.tags === undefined ? {} : { tags: change.tags }),
    ...(change.sourcePaths === undefined ? { sourcePaths: change.evidencePaths } : { sourcePaths: change.sourcePaths }),
    ...(change.frontmatter === undefined ? {} : { frontmatter: resolvedFrontmatter(change) }),
    guardedUpdate: true,
  };
}

function resolvedFrontmatter(change: MaintenanceChange): Record<string, unknown> {
  if (change.action === "resolveStale") return { ...(change.frontmatter ?? {}), stale: false };
  if (change.action === "resolveReview") return { ...(change.frontmatter ?? {}), review_required: false };
  return change.frontmatter ?? {};
}

function clearLifecycleMetadata(frontmatter: OkfFrontmatter, action: MaintenanceChangeAction): OkfFrontmatter {
  if (action === "resolveReview") return clearReviewMetadata(frontmatter);
  if (action === "resolveStale") return clearStaleMetadata(frontmatter);
  return frontmatter;
}

function clearReviewMetadata(frontmatter: OkfFrontmatter): OkfFrontmatter {
  const resolved = { ...frontmatter };
  delete resolved.review_required_at;
  delete resolved.review_required_reason;
  delete resolved.review_required_source_paths;
  return { ...resolved, review_required: false };
}

function clearStaleMetadata(frontmatter: OkfFrontmatter): OkfFrontmatter {
  const resolved = { ...frontmatter };
  delete resolved.stale_at;
  delete resolved.stale_reason;
  delete resolved.stale_source_paths;
  delete resolved.review_required_at;
  delete resolved.review_required_reason;
  delete resolved.review_required_source_paths;
  return { ...resolved, stale: false, review_required: false };
}

function reconcileInitCatalog(
  snapshot: BundleSnapshot,
  conceptWrites: BundleDocument[],
  descriptor: WikiInitDescriptor,
) {
  const projected = projectSnapshot(snapshot, conceptWrites, []);
  const paths = new Set(projected.documents.map((document) => document.path));
  const entryPointPath = descriptor.organization.catalog?.entryPointPath;
  if (entryPointPath !== undefined && !paths.has(entryPointPath)) return undefined;
  const entries = readConcepts(projected).map((document) => ({
    path: document.path,
    title:
      typeof document.frontmatter.title === "string" && document.frontmatter.title.trim() !== ""
        ? document.frontmatter.title
        : document.path,
    type: document.frontmatter.type,
  }));
  const catalog = descriptor.organization.catalog;
  if (catalog === undefined) return undefined;
  return reconcileCatalog(
    snapshot.documents,
    buildProgressiveIndexFiles(entries, {
      title: catalog.title,
      ...(catalog.description === undefined ? {} : { description: catalog.description }),
      ...(entryPointPath === undefined ? {} : { entryPointPath }),
    }),
  );
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort((left, right) => left.localeCompare(right))
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}
