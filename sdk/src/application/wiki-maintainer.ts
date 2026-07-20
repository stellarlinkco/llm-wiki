import { ConfigurationError, MaintenancePlanError, RevisionConflictError } from "../domain/errors.js";
import {
  extractInlineMarkdownLinksOutsideCode,
  extractMarkdownLinksOutsideCode,
  normalizeBundleCitationPath,
  parseMarkdown,
  resolveBundleLinkTarget,
} from "../domain/markdown.js";
import type {
  BundleDocument,
  BundleSnapshot,
  BundleStore,
  ChangeSet,
  LLMProvider,
  MaintenanceActionResult,
  MaintenanceChange,
  MaintenancePlan,
  MaintenancePlanOptions,
  MaintenancePolicy,
  MaintenanceResult,
  NormalizedWikiOrganizationPolicy,
  SearchAdapter,
  ValidationReport,
  WikiBlueprint,
  WikiDiscoveryOptions,
  WikiInitDescriptor,
  WikiMaintainer,
} from "../domain/types.js";
import { documentAt, publishSnapshot, readConcepts, safeLogValue } from "./bundle-documents.js";
import { emptyChangeSet } from "./helpers.js";
import { generateWithRuntime } from "./llm-runtime.js";
import {
  prepareApplication,
  projectSnapshot,
  rejectPreparedWrites,
  stableStringify,
  type PreparedApplication,
} from "./maintenance-application.js";
import { normalizePlan, normalizePolicy, validatePlanHeader } from "./maintenance-plan.js";
import { validateBundleSnapshot } from "./validation.js";
import {
  initDescriptorForBlueprint,
  normalizeBlueprint,
  normalizeOrganizationPolicy,
  resolveEvidencePaths,
  validateInitDescriptor,
} from "./wiki-blueprint.js";

type PlanNormalization =
  | { ok: true; plan: MaintenancePlan }
  | { ok: false; code: "invalid_plan" | "invalid_evidence" | "revision_conflict"; error: string };

export class DefaultWikiMaintainer implements WikiMaintainer {
  constructor(
    private readonly store: BundleStore,
    private readonly search: SearchAdapter,
    private readonly llm: LLMProvider | undefined,
  ) {}

  async discover(options: WikiDiscoveryOptions): Promise<WikiBlueprint> {
    if (this.llm === undefined) throw new ConfigurationError("LLM provider is required for Wiki discovery.");
    const snapshot = await this.store.snapshot();
    const organization = normalizeOrganizationPolicy(options.organization);
    const evidencePaths = resolveEvidencePaths(snapshot, options.evidencePaths);
    const response = await generateWithRuntime(this.llm, {
      structuredOutput: { type: "json" },
      ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
      messages: discoveryMessages(snapshot, evidencePaths, organization),
    });
    return normalizeBlueprint(snapshot, evidencePaths, organization, response.json ?? response.text);
  }

  async plan(options: MaintenancePlanOptions): Promise<MaintenancePlan> {
    if (this.llm === undefined) throw new ConfigurationError("LLM provider is required for maintenance planning.");
    const snapshot = await this.store.snapshot();
    const policy = normalizePolicy(options.policy);
    const evidencePaths = resolveEvidencePaths(snapshot, options.evidencePaths);
    const initDescriptor =
      options.mode === "init" ? initDescriptorForBlueprint(snapshot, options.blueprint, evidencePaths) : undefined;
    const response = await generateWithRuntime(this.llm, {
      structuredOutput: { type: "json" },
      ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
      messages: maintenancePlanMessages(snapshot, options, policy, evidencePaths, initDescriptor),
    });
    return normalizePlan(
      snapshot.revision,
      options,
      policy,
      evidencePaths,
      response.json ?? response.text,
      initDescriptor,
    );
  }

  async apply(plan: MaintenancePlan): Promise<MaintenanceResult> {
    const snapshot = await this.store.snapshot();
    const validation = validateBundleSnapshot(snapshot);
    const normalized = normalizeApplicationPlan(plan, snapshot);
    if (!normalized.ok) return rejectedResult(plan, snapshot, emptyFailureSet(normalized), validation);

    const prepared = prepareApplication(snapshot, normalized.plan);
    if (prepared.writes.length === 0) return resultWithoutWrites(normalized.plan, snapshot, prepared, validation);

    const projected = projectSnapshot(snapshot, prepared.writes, prepared.deletes);
    const projectedValidation = validateBundleSnapshot(projected);
    const rejection = projectedApplicationRejection(validation, projectedValidation, projected, normalized.plan);
    if (rejection !== undefined) {
      rejectPreparedWrites(prepared, rejection.code, rejection.error);
      return rejectedResult(normalized.plan, snapshot, prepared.changes, projectedValidation, prepared.actions);
    }

    return await commitApplication(this.store, this.search, normalized.plan, prepared, validation);
  }
}

function hasNewValidationErrors(baseline: ValidationReport, projected: ValidationReport): boolean {
  const baselineErrors = new Set(baseline.errors.map(validationFindingKey));
  return projected.errors.some((finding) => !baselineErrors.has(validationFindingKey(finding)));
}

function validationFindingKey(finding: ValidationReport["errors"][number]): string {
  return `${finding.path}\u0000${finding.code}\u0000${finding.message}`;
}

function projectedApplicationRejection(
  baseline: ValidationReport,
  projectedValidation: ValidationReport,
  projected: BundleSnapshot,
  plan: MaintenancePlan,
): { code: string; error: string } | undefined {
  if (hasNewValidationErrors(baseline, projectedValidation)) {
    return { code: "validation_rejected", error: "Maintenance changes introduce validation errors." };
  }
  return projectedRelationshipRejection(projected, plan.initDescriptor);
}

function projectedRelationshipRejection(
  projected: BundleSnapshot,
  descriptor: WikiInitDescriptor | undefined,
): { code: string; error: string } | undefined {
  if (descriptor === undefined) return undefined;
  for (const relationship of descriptor.relationships) {
    if (!projectedRelationshipResolves(projected, relationship.from, relationship.to)) {
      return {
        code: "invalid_evidence",
        error: `Blueprint relationship '${relationship.from}' -> '${relationship.to}' does not resolve in the projected Bundle.`,
      };
    }
  }
  return undefined;
}

function projectedRelationshipResolves(projected: BundleSnapshot, fromPath: string, toPath: string): boolean {
  const from = documentAt(projected, fromPath);
  const to = documentAt(projected, toPath);
  if (from === undefined || to === undefined) return false;
  const toType = parseMarkdown(to.content).frontmatter.type;
  if (typeof toType !== "string" || toType.trim() === "" || toType === "Source Document") return false;
  return extractMarkdownLinksOutsideCode(parseMarkdown(from.content).body).some(
    (target) => resolveBundleLinkTarget(fromPath, target) === toPath,
  );
}

function maintenancePlanMessages(
  snapshot: BundleSnapshot,
  options: MaintenancePlanOptions,
  policy: Required<MaintenancePolicy>,
  evidencePaths: string[],
  initDescriptor: WikiInitDescriptor | undefined,
) {
  const evidence = evidencePaths.map((path) => ({ path, content: requireDocument(snapshot, path).content }));
  return [
    {
      role: "system" as const,
      content:
        'Return JSON only: {"changes":[{"action":"create|update|resolveReview|resolveStale|skip","path":"concepts/name.md","title":"...","body":"...","evidencePaths":["sources/name.md"],"reason":"..."}]}. Propose only canonical concept paths and supplied evidence. Every non-skip change body must cite every declared evidence path with a Markdown link.',
    },
    {
      role: "user" as const,
      content: JSON.stringify({
        mode: options.mode,
        query: options.query,
        instructions: options.instructions,
        policy,
        evidence,
        concepts: conceptInventory(snapshot),
        ...(initDescriptor === undefined ? {} : { initDescriptor }),
      }),
    },
  ];
}

function normalizeApplicationPlan(plan: unknown, snapshot: BundleSnapshot): PlanNormalization {
  try {
    validatePlanHeader(plan);
    if (plan.baseRevision !== snapshot.revision) {
      return {
        ok: false,
        code: "revision_conflict",
        error: new RevisionConflictError(plan.baseRevision, snapshot.revision).message,
      };
    }
    const policy = normalizePolicy(plan.policy);
    const initDescriptor = plan.mode === "init" ? validateInitDescriptor(snapshot, plan.initDescriptor) : undefined;
    if (
      initDescriptor !== undefined &&
      stableStringify(plan.evidencePaths) !== stableStringify(initDescriptor.evidencePaths)
    ) {
      throw new MaintenancePlanError("invalid_plan", "Init plan evidence does not match its descriptor.");
    }
    const normalized = normalizePlan(
      snapshot.revision,
      { mode: plan.mode, query: plan.query, policy, evidencePaths: plan.evidencePaths },
      policy,
      resolveEvidencePaths(snapshot, plan.evidencePaths),
      { changes: plan.changes },
      initDescriptor,
    );
    validatePlanEvidence(snapshot, normalized);
    return { ok: true, plan: normalized };
  } catch (error) {
    return {
      ok: false,
      code:
        error instanceof MaintenancePlanError && error.code === "invalid_evidence"
          ? "invalid_evidence"
          : "invalid_plan",
      error: message(error),
    };
  }
}

function emptyFailureSet(failure: Exclude<PlanNormalization, { ok: true }>): ChangeSet {
  const changes = emptyChangeSet("maintain");
  changes.failed.push({ path: "maintain", code: failure.code, error: failure.error });
  return changes;
}

function resultWithoutWrites(
  plan: MaintenancePlan,
  snapshot: BundleSnapshot,
  prepared: PreparedApplication,
  validation: ValidationReport,
): MaintenanceResult {
  return {
    status: prepared.changes.failed.length === 0 ? "no-op" : "rejected",
    baseRevision: plan.baseRevision,
    currentRevision: snapshot.revision,
    changes: prepared.changes,
    actions: prepared.actions,
    validation,
  };
}

async function commitApplication(
  store: BundleStore,
  search: SearchAdapter,
  plan: MaintenancePlan,
  prepared: PreparedApplication,
  validation: ValidationReport,
): Promise<MaintenanceResult> {
  let commit;
  try {
    commit = await store.commit({
      expectedRevision: plan.baseRevision,
      writes: prepared.writes,
      deletes: prepared.deletes,
      audit: { operation: "maintain", lines: maintenanceAuditLines(plan, prepared.changes) },
    });
  } catch (error) {
    return await rejectedCommitResult(store, plan, prepared, validation, error);
  }
  await publishMaintenanceSnapshot(store, search, commit.revision, prepared.changes);
  return await committedMaintenanceResult(store, plan, prepared, validation, commit.revision);
}

async function rejectedCommitResult(
  store: BundleStore,
  plan: MaintenancePlan,
  prepared: PreparedApplication,
  validation: ValidationReport,
  error: unknown,
): Promise<MaintenanceResult> {
  const code = error instanceof RevisionConflictError ? "revision_conflict" : "commit_failed";
  const failure = message(error);
  rejectPreparedWrites(prepared, code, failure);
  prepared.changes.failed.push({ path: "maintain", code, error: failure });
  return rejectedResult(plan, await store.snapshot(), prepared.changes, validation, prepared.actions);
}

async function committedMaintenanceResult(
  store: BundleStore,
  plan: MaintenancePlan,
  prepared: PreparedApplication,
  validation: ValidationReport,
  revision: string,
): Promise<MaintenanceResult> {
  try {
    const current = await store.snapshot();
    return {
      status: prepared.changes.failed.length === 0 ? "applied" : "partial",
      baseRevision: plan.baseRevision,
      committedRevision: revision,
      currentRevision: current.revision,
      changes: prepared.changes,
      actions: prepared.actions,
      validation: validateBundleSnapshot(current),
    };
  } catch (error) {
    prepared.changes.warnings.push({
      path: "maintain",
      code: "post_commit_inspection_failed",
      message: message(error),
    });
    return {
      status: prepared.changes.failed.length === 0 ? "applied" : "partial",
      baseRevision: plan.baseRevision,
      committedRevision: revision,
      currentRevision: revision,
      changes: prepared.changes,
      actions: prepared.actions,
      validation,
    };
  }
}

async function publishMaintenanceSnapshot(
  store: BundleStore,
  search: SearchAdapter,
  revision: string,
  changes: ChangeSet,
): Promise<void> {
  try {
    await publishSnapshot(store, search, revision);
  } catch (error) {
    changes.warnings.push({ path: "maintain", code: "reindex_failed", message: message(error) });
  }
}

function discoveryMessages(
  snapshot: BundleSnapshot,
  evidencePaths: string[],
  organization: NormalizedWikiOrganizationPolicy,
) {
  const evidence = evidencePaths.map((path) => ({ path, content: requireDocument(snapshot, path).content }));
  return [
    {
      role: "system" as const,
      content:
        'Return JSON only: {"pages":[{"path":"concepts/name.md","title":"...","description":"...","type":"Concept","tags":[],"evidencePaths":["sources/name.md"],"reason":"..."}],"relationships":[{"from":"concepts/one.md","to":"concepts/two.md","meaning":"...","evidencePaths":["sources/name.md"]}],"backlog":[{"topic":"...","reason":"...","evidencePaths":["sources/name.md"]}]}. Do not generate prose bodies.',
    },
    {
      role: "user" as const,
      content: JSON.stringify({ evidence, organization, concepts: conceptInventory(snapshot) }),
    },
  ];
}

function validatePlanEvidence(snapshot: BundleSnapshot, plan: MaintenancePlan): void {
  plan.evidencePaths.forEach((path) => {
    requireDocument(snapshot, path);
  });
  plan.changes.forEach((change) => {
    validateChangeEvidence(snapshot, change, plan.initDescriptor);
  });
}

function validateChangeEvidence(
  snapshot: BundleSnapshot,
  change: MaintenanceChange,
  descriptor?: WikiInitDescriptor,
): void {
  change.evidencePaths.forEach((path) => {
    requireDocument(snapshot, path);
  });
  validateEvidenceSubset(change, change.sourcePaths ?? change.evidencePaths, "source path");
  const bundleCitations = extractMarkdownLinksOutsideCode(change.body ?? "")
    .map((target) => resolvedMaintenanceLink(change.path, target))
    .filter((path): path is string => path !== undefined);
  const sourceCitations = [
    ...new Set(bundleCitations.filter((path) => path.startsWith("sources/") || path.startsWith("references/"))),
  ];
  validateEvidenceSubset(change, sourceCitations, "citation");
  if (change.action !== "skip" && unsupportedEvidenceLink(change.body ?? "", sourceCitations)) {
    throw new MaintenancePlanError(
      "invalid_evidence",
      `Maintenance change '${change.path}' must use inline Markdown links for source and reference evidence.`,
    );
  }
  if (change.action !== "skip" && !sameStringSet(sourceCitations, change.evidencePaths)) {
    throw new MaintenancePlanError(
      "invalid_evidence",
      `Maintenance change '${change.path}' must cite every declared evidence path in its body.`,
    );
  }
  const conceptCitations = bundleCitations.filter((path) => path.startsWith("concepts/"));
  if (conceptCitations.length > 0) validateConceptRelationshipSubset(snapshot, change, conceptCitations, descriptor);
}

function unsupportedEvidenceLink(body: string, sourceCitations: string[]): boolean {
  return sourceCitations.some((path) => !inlineMarkdownLinkTarget(body, path));
}

function inlineMarkdownLinkTarget(body: string, path: string): boolean {
  return extractInlineMarkdownLinksOutsideCode(body).some((target) => normalizeBundleCitationPath(target) === path);
}

function resolvedMaintenanceLink(documentPath: string, target: string): string | undefined {
  const canonical = normalizeBundleCitationPath(target);
  const withoutFragment = target.split("#", 1)[0] ?? "";
  if (canonical !== undefined && (withoutFragment === canonical || withoutFragment === `/${canonical}`)) {
    return canonical;
  }
  return resolveBundleLinkTarget(documentPath, target);
}

function validateConceptRelationshipSubset(
  snapshot: BundleSnapshot,
  change: MaintenanceChange,
  paths: string[],
  descriptor: WikiInitDescriptor | undefined,
): void {
  const authorized = descriptorRelationships(change, descriptor);
  if (change.action === "resolveReview") {
    existingConceptRelationships(snapshot, change.path).forEach((path) => authorized.add(path));
  }
  const unavailable = paths.find((path) => !authorized.has(path));
  if (unavailable !== undefined) {
    throw new MaintenancePlanError(
      "invalid_evidence",
      `Maintenance change '${change.path}' includes an unapproved concept citation '${unavailable}'.`,
    );
  }
}

function descriptorRelationships(change: MaintenanceChange, descriptor: WikiInitDescriptor | undefined): Set<string> {
  if (descriptor === undefined) return new Set();
  return new Set(
    descriptor.relationships
      .filter((relationship) => relationship.from === change.path)
      .map((relationship) => relationship.to),
  );
}

function existingConceptRelationships(snapshot: BundleSnapshot, path: string): string[] {
  const existing = documentAt(snapshot, path);
  if (existing === undefined) return [];
  return extractMarkdownLinksOutsideCode(parseMarkdown(existing.content).body)
    .map((target) => resolveBundleLinkTarget(path, target))
    .filter((target): target is string => target?.startsWith("concepts/") ?? false);
}

function validateEvidenceSubset(change: MaintenanceChange, paths: string[], kind: string): void {
  const unavailable = paths.find((path) => !change.evidencePaths.includes(path));
  if (unavailable !== undefined) {
    throw new MaintenancePlanError(
      "invalid_evidence",
      `Maintenance change '${change.path}' includes unapproved ${kind} '${unavailable}'.`,
    );
  }
}

function sameStringSet(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((path) => right.includes(path));
}

function maintenanceAuditLines(plan: MaintenancePlan, changes: ChangeSet): string[] {
  return [
    `Mode: ${plan.mode}`,
    `Evidence: ${plan.evidencePaths.map(safeLogValue).join(", ")}`,
    ...changes.created.map((path) => `Created: ${path}`),
    ...changes.updated.map((path) => `Updated: ${path}`),
    ...plan.changes
      .filter((change) => change.action === "resolveReview" && changes.updated.includes(change.path))
      .map((change) => `Resolved review: ${change.path}`),
    ...plan.changes
      .filter((change) => change.action === "resolveStale" && changes.updated.includes(change.path))
      .map((change) => `Resolved stale: ${change.path}`),
  ];
}

function rejectedResult(
  plan: unknown,
  snapshot: BundleSnapshot,
  changes: ChangeSet,
  validation: ValidationReport,
  actions: MaintenanceActionResult[] = [],
): MaintenanceResult {
  return {
    status: "rejected",
    baseRevision: planBaseRevision(plan),
    currentRevision: snapshot.revision,
    changes,
    actions,
    validation,
  };
}

function planBaseRevision(plan: unknown): string {
  return isRecord(plan) && typeof plan.baseRevision === "string" ? plan.baseRevision : "";
}

function conceptInventory(snapshot: BundleSnapshot): { path: string; title: string; type: string }[] {
  return readConcepts(snapshot)
    .filter((concept) => concept.frontmatter.type !== "Source Document")
    .map((concept) => ({
      path: concept.path,
      title: typeof concept.frontmatter.title === "string" ? concept.frontmatter.title : concept.path,
      type: concept.frontmatter.type,
    }));
}

function requireDocument(snapshot: BundleSnapshot, path: string): BundleDocument {
  const document = documentAt(snapshot, path);
  if (document === undefined) {
    throw new MaintenancePlanError("invalid_evidence", `Maintenance evidence path is unavailable: '${path}'.`);
  }
  return document;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
