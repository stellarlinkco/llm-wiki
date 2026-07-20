import { MaintenancePlanError } from "../domain/errors.js";
import type {
  MaintenanceChange,
  MaintenanceChangeAction,
  MaintenancePlan,
  MaintenancePlanOptions,
  MaintenancePolicy,
  WikiInitDescriptor,
} from "../domain/types.js";
import { documentOutputPath } from "./bundle-documents.js";

export function validatePlanHeader(plan: unknown): asserts plan is MaintenancePlan {
  if (!isRecord(plan) || !hasRequiredPlanFields(plan) || !hasValidDescriptorMode(plan)) {
    throw new MaintenancePlanError("invalid_plan", "Maintenance plan has an invalid header.");
  }
}

export function normalizePolicy(policy: MaintenancePolicy | undefined): Required<MaintenancePolicy> {
  const maxChanges = policy?.maxChanges ?? 10;
  if (!Number.isSafeInteger(maxChanges) || maxChanges < 0) {
    throw new MaintenancePlanError("invalid_policy", "Maintenance policy maxChanges must be a non-negative integer.");
  }
  const protectedPaths = [...new Set(policy?.protectedPaths ?? [])].sort((left, right) => left.localeCompare(right));
  protectedPaths.forEach(validateProtectedPath);
  return { maxChanges, protectedPaths };
}

export function normalizePlan(
  baseRevision: string,
  options: Pick<MaintenancePlanOptions, "mode" | "query" | "policy" | "evidencePaths">,
  policy: Required<MaintenancePolicy>,
  evidencePaths: string[],
  value: unknown,
  initDescriptor?: WikiInitDescriptor,
): MaintenancePlan {
  const initPages =
    initDescriptor === undefined ? undefined : new Map(initDescriptor.pages.map((page) => [page.path, page]));
  const parsedChanges = parseChanges(value).map((change) =>
    normalizeChange(change, policy, evidencePaths, options.mode, initPages),
  );
  if (parsedChanges.filter((change) => change.action !== "skip").length > policy.maxChanges) {
    throw new MaintenancePlanError("maintenance_budget_exceeded", "Maintenance plan exceeds maxChanges.");
  }
  validateUniqueChangePaths(parsedChanges);
  const changes = options.mode === "init" ? bindInitChanges(parsedChanges, initDescriptor) : parsedChanges;
  return {
    version: 1,
    baseRevision,
    mode: options.mode,
    query: options.query,
    policy,
    evidencePaths: [...evidencePaths],
    ...(initDescriptor === undefined ? {} : { initDescriptor }),
    changes: changes.sort(compareChanges),
  };
}

function hasRequiredPlanFields(plan: Record<string, unknown>): boolean {
  return (
    plan.version === 1 &&
    (plan.mode === "init" || plan.mode === "update") &&
    typeof plan.baseRevision === "string" &&
    typeof plan.query === "string" &&
    isMaintenancePolicy(plan.policy) &&
    Array.isArray(plan.evidencePaths) &&
    Array.isArray(plan.changes)
  );
}

function hasValidDescriptorMode(plan: Record<string, unknown>): boolean {
  return (plan.mode === "init") === (plan.initDescriptor !== undefined);
}

function isMaintenancePolicy(value: unknown): value is Required<MaintenancePolicy> {
  return (
    isRecord(value) &&
    typeof value.maxChanges === "number" &&
    Number.isSafeInteger(value.maxChanges) &&
    value.maxChanges >= 0 &&
    Array.isArray(value.protectedPaths) &&
    value.protectedPaths.every((entry) => typeof entry === "string")
  );
}

function validateProtectedPath(path: string): void {
  if (documentOutputPath(path, "concepts") === undefined) {
    throw new MaintenancePlanError(
      "invalid_policy",
      "Maintenance protected paths must be canonical concepts/*.md paths.",
    );
  }
}

function parseChanges(value: unknown): unknown[] {
  const payload = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  if (!isRecord(payload) || !Array.isArray(payload.changes)) {
    throw new MaintenancePlanError("invalid_provider_output", "Maintenance response must include a changes array.");
  }
  return payload.changes;
}

function normalizeChange(
  value: unknown,
  policy: Required<MaintenancePolicy>,
  evidencePaths: string[],
  mode: MaintenancePlanOptions["mode"],
  initPages: Map<string, WikiInitDescriptor["pages"][number]> | undefined,
): MaintenanceChange {
  const input = changeInput(value);
  const path = validatedChangePath(input.path);
  const action = actionForPolicy(validatedAction(input.action, mode), path, policy);
  const changeEvidence = normalizeChangeEvidence(input.evidencePaths, evidencePaths, action, path);
  const page = mode === "init" ? initPages?.get(path) : undefined;
  validateChangeContent(input, action, path, page);
  return {
    action,
    path,
    ...optionalChangeFields(input, page),
    evidencePaths: changeEvidence,
    reason:
      action === "skip" && policy.protectedPaths.includes(path)
        ? "Protected by maintenance policy."
        : input.reason.trim(),
  };
}

function changeInput(value: unknown): Record<string, unknown> & { path: string; reason: string } {
  if (!isRecord(value) || typeof value.path !== "string" || typeof value.reason !== "string") {
    throw new MaintenancePlanError("invalid_maintenance_action", "Maintenance change requires a path and reason.");
  }
  return { ...value, path: value.path, reason: value.reason };
}

function validatedChangePath(value: string): string {
  const path = documentOutputPath(value, "concepts");
  if (path === undefined) {
    throw new MaintenancePlanError(
      "invalid_maintenance_action",
      "Maintenance change requires a canonical concepts/*.md path.",
    );
  }
  return path;
}

function validatedAction(value: unknown, mode: MaintenancePlanOptions["mode"]): MaintenanceChangeAction {
  if (!isMaintenanceAction(value)) {
    throw new MaintenancePlanError("invalid_maintenance_action", "Maintenance change has an invalid action.");
  }
  if (mode === "init" && value !== "create" && value !== "skip") {
    throw new MaintenancePlanError(
      "invalid_maintenance_action",
      "Init maintenance plans may only create or skip concepts.",
    );
  }
  return value;
}

function isMaintenanceAction(value: unknown): value is MaintenanceChangeAction {
  return typeof value === "string" && ["create", "update", "resolveReview", "resolveStale", "skip"].includes(value);
}

function actionForPolicy(
  action: MaintenanceChangeAction,
  path: string,
  policy: Required<MaintenancePolicy>,
): MaintenanceChangeAction {
  return policy.protectedPaths.includes(path) && action !== "skip" ? "skip" : action;
}

function normalizeChangeEvidence(
  value: unknown,
  available: string[],
  action: MaintenanceChangeAction,
  path: string,
): string[] {
  const evidence = Array.isArray(value) ? value.map(String) : [];
  const normalized = [...new Set(evidence)].sort((left, right) => left.localeCompare(right));
  if (action !== "skip" && normalized.length === 0) {
    throw new MaintenancePlanError("invalid_evidence", `Maintenance change '${path}' requires evidence.`);
  }
  if (normalized.some((entry) => !available.includes(entry))) {
    throw new MaintenancePlanError("invalid_evidence", `Maintenance change '${path}' cites unavailable evidence.`);
  }
  return normalized;
}

function validateChangeContent(
  input: Record<string, unknown>,
  action: MaintenanceChangeAction,
  path: string,
  page: WikiInitDescriptor["pages"][number] | undefined,
): void {
  if (action === "skip") return;
  if (typeof input.body !== "string" || (page === undefined && typeof input.title !== "string")) {
    throw new MaintenancePlanError(
      "invalid_maintenance_action",
      `Maintenance change '${path}' requires title and body.`,
    );
  }
  const requestedType = input.type ?? (isRecord(input.frontmatter) ? input.frontmatter.type : undefined);
  if (requestedType === "Source Document") {
    throw new MaintenancePlanError(
      "invalid_maintenance_action",
      `Maintenance change '${path}' cannot create a Source Document under concepts/.`,
    );
  }
}

function optionalChangeFields(
  input: Record<string, unknown>,
  page: WikiInitDescriptor["pages"][number] | undefined,
): Partial<MaintenanceChange> {
  return {
    ...pageMetadataFields(input, page),
    ...bodyAndSourceFields(input),
  };
}

function pageMetadataFields(
  input: Record<string, unknown>,
  page: WikiInitDescriptor["pages"][number] | undefined,
): Partial<MaintenanceChange> {
  const metadata: Partial<MaintenanceChange> = {};
  assignString(metadata, "title", input.title, page?.title);
  assignString(metadata, "description", input.description, page?.description);
  assignString(metadata, "type", input.type, page?.type);
  const tags = Array.isArray(input.tags) ? normalizeStrings(input.tags) : page?.tags;
  if (tags !== undefined) metadata.tags = tags;
  return metadata;
}

function assignString(
  fields: Partial<MaintenanceChange>,
  key: "title" | "description" | "type",
  value: unknown,
  fallback: string | undefined,
): void {
  const resolved = typeof value === "string" ? value : fallback;
  if (resolved !== undefined) fields[key] = resolved;
}

function bodyAndSourceFields(input: Record<string, unknown>): Partial<MaintenanceChange> {
  const fields: Partial<MaintenanceChange> = {};
  if (typeof input.body === "string") fields.body = input.body.replace(/\r\n?/g, "\n");
  if (Array.isArray(input.sourcePaths)) fields.sourcePaths = normalizeStrings(input.sourcePaths);
  if (isRecord(input.frontmatter)) fields.frontmatter = sortRecord(input.frontmatter);
  return fields;
}

function normalizeStrings(values: unknown[]): string[] {
  return [...new Set(values.map(String))].sort((left, right) => left.localeCompare(right));
}

function sortRecord(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).sort(([left], [right]) => left.localeCompare(right)));
}

function validateUniqueChangePaths(changes: MaintenanceChange[]): void {
  const paths = changes.map((change) => change.path);
  if (new Set(paths).size !== paths.length) {
    throw new MaintenancePlanError("invalid_maintenance_action", "Maintenance plan duplicates a concept path.");
  }
}

function bindInitChanges(
  changes: MaintenanceChange[],
  descriptor: WikiInitDescriptor | undefined,
): MaintenanceChange[] {
  if (descriptor === undefined) {
    throw new MaintenancePlanError("invalid_plan", "Init maintenance plan requires a descriptor.");
  }
  const pages = new Map(descriptor.pages.map((page) => [page.path, page]));
  const bound = changes.map((change) => bindInitChange(change, pages));
  const created = new Set(bound.map((change) => change.path));
  const omitted = descriptor.pages.find((page) => !created.has(page.path));
  if (omitted !== undefined) {
    throw new MaintenancePlanError("invalid_plan", `Init maintenance plan omits Blueprint page '${omitted.path}'.`);
  }
  return bound;
}

function bindInitChange(
  change: MaintenanceChange,
  pages: Map<string, WikiInitDescriptor["pages"][number]>,
): MaintenanceChange {
  const page = pages.get(change.path);
  if (page === undefined || change.action !== "create" || !initEvidenceIsAuthorized(change, page)) {
    throw new MaintenancePlanError(
      "invalid_plan",
      `Init maintenance change '${change.path}' is not authorized by its descriptor.`,
    );
  }
  validateExplicitInitMetadata(change, page);
  return {
    ...change,
    title: page.title,
    description: page.description,
    type: page.type,
    tags: page.tags,
  };
}

function initEvidenceIsAuthorized(change: MaintenanceChange, page: WikiInitDescriptor["pages"][number]): boolean {
  return change.evidencePaths.every((path) => page.evidencePaths.includes(path));
}

function validateExplicitInitMetadata(change: MaintenanceChange, page: WikiInitDescriptor["pages"][number]): void {
  if (
    (change.title !== undefined && change.title !== page.title) ||
    (change.description !== undefined && change.description !== page.description) ||
    (change.type !== undefined && change.type !== page.type) ||
    (change.tags !== undefined && !sameStrings(change.tags, page.tags))
  ) {
    throw new MaintenancePlanError(
      "invalid_plan",
      `Init maintenance change '${change.path}' is not authorized by its descriptor.`,
    );
  }
}

function sameStrings(value: string[], expected: string[]): boolean {
  return value.length === expected.length && value.every((item, index) => item === expected[index]);
}

function compareChanges(left: MaintenanceChange, right: MaintenanceChange): number {
  return left.path.localeCompare(right.path) || left.action.localeCompare(right.action);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
