import type {
  BundleSnapshot,
  WikiBlueprint,
  WikiEvaluationOptions,
  WikiQualityFinding,
  WikiQualityReport,
} from "../domain/types.js";
import {
  extractMarkdownLinksOutsideCode,
  extractSourceDependencies,
  parseMarkdown,
  resolveBundleLinkTarget,
  titleFromPath,
} from "../domain/markdown.js";
import { documentAt, readConcepts } from "./bundle-documents.js";
import { buildProgressiveIndexFiles, isSdkOwnedCatalog, reconcileCatalog } from "./index-catalog.js";

export function evaluateWikiSnapshot(snapshot: BundleSnapshot, options: WikiEvaluationOptions = {}): WikiQualityReport {
  validateEvaluationOptions(options);
  const findings: WikiQualityFinding[] = [];
  const concepts = readConcepts(snapshot).filter((document) => document.frontmatter.type !== "Source Document");
  const paths = new Set(snapshot.documents.map((document) => document.path));
  concepts.forEach((concept) => {
    addConceptFindings(concept, paths, options, findings);
  });
  if (options.detectDuplicateTitles === true) addDuplicateTitleFindings(concepts, findings);
  if (options.organization !== undefined) addOrphanFindings(concepts, options, findings);
  if (options.blueprint !== undefined) evaluateBlueprint(snapshot, options.blueprint, findings);
  addCatalogFindings(snapshot, concepts, options, findings);
  return { revision: snapshot.revision, findings: findings.sort(compareFinding) };
}

function addConceptFindings(
  concept: ReturnType<typeof readConcepts>[number],
  paths: ReadonlySet<string>,
  options: WikiEvaluationOptions,
  findings: WikiQualityFinding[],
): void {
  addProvenanceFindings(concept, paths, findings);
  addLifecycleFindings(concept, findings);
  if (options.minimumBodyCharacters !== undefined && concept.body.trim().length < options.minimumBodyCharacters) {
    findings.push(
      finding(
        "warning",
        "thin_concept",
        concept.path,
        `Concept body is shorter than ${String(options.minimumBodyCharacters)} characters.`,
      ),
    );
  }
}

function addProvenanceFindings(
  concept: ReturnType<typeof readConcepts>[number],
  paths: ReadonlySet<string>,
  findings: WikiQualityFinding[],
): void {
  const dependencies = extractSourceDependencies(concept.path, concept.frontmatter, concept.body);
  if (dependencies.length === 0) {
    findings.push(
      finding("warning", "missing_provenance", concept.path, "Concept has no canonical source provenance."),
    );
  }
  dependencies
    .filter((dependency) => !paths.has(dependency.path))
    .forEach((dependency) => {
      findings.push(
        finding(
          "error",
          "missing_provenance_source",
          concept.path,
          `Provenance source '${dependency.path}' is unavailable.`,
        ),
      );
    });
}

function addLifecycleFindings(concept: ReturnType<typeof readConcepts>[number], findings: WikiQualityFinding[]): void {
  if (concept.frontmatter.stale === "true") {
    findings.push(finding("warning", "stale_concept", concept.path, "Concept is stale after source removal."));
  }
  if (concept.frontmatter.review_required === "true") {
    findings.push(finding("warning", "review_required", concept.path, "Concept requires review after source change."));
  }
}

function validateEvaluationOptions(options: WikiEvaluationOptions): void {
  if (
    options.minimumBodyCharacters !== undefined &&
    (!Number.isSafeInteger(options.minimumBodyCharacters) || options.minimumBodyCharacters < 0)
  ) {
    throw new Error("Wiki evaluation minimumBodyCharacters must be a non-negative safe integer.");
  }
}

function finding(
  severity: WikiQualityFinding["severity"],
  code: string,
  path: string | undefined,
  message: string,
): WikiQualityFinding {
  return { severity, code, ...(path === undefined ? {} : { path }), message };
}

function addDuplicateTitleFindings(concepts: ReturnType<typeof readConcepts>, findings: WikiQualityFinding[]): void {
  const byTitle = new Map<string, string[]>();
  for (const concept of concepts) {
    const title = (
      typeof concept.frontmatter.title === "string" ? concept.frontmatter.title : titleFromPath(concept.path)
    )
      .trim()
      .toLocaleLowerCase();
    const entries = byTitle.get(title) ?? [];
    entries.push(concept.path);
    byTitle.set(title, entries);
  }
  for (const [title, paths] of byTitle) {
    if (paths.length < 2) continue;
    for (const path of paths.sort()) {
      findings.push(finding("warning", "duplicate_title", path, `Concept title duplicates '${title}'.`));
    }
  }
}

function addOrphanFindings(
  concepts: ReturnType<typeof readConcepts>,
  options: WikiEvaluationOptions,
  findings: WikiQualityFinding[],
): void {
  const excluded = orphanExclusions(options);
  const referenced = referencedConceptPaths(concepts);
  concepts
    .filter((concept) => !excluded.has(concept.path) && !referenced.has(concept.path))
    .forEach((concept) => {
      findings.push(finding("info", "orphan_concept", concept.path, "Concept is not linked by another concept."));
    });
}

function orphanExclusions(options: WikiEvaluationOptions): Set<string> {
  const excluded = new Set(options.excludeOrphanPaths ?? []);
  const entryPointPath = options.organization?.catalog?.entryPointPath;
  if (entryPointPath !== undefined) excluded.add(entryPointPath);
  return excluded;
}

function referencedConceptPaths(concepts: ReturnType<typeof readConcepts>): Set<string> {
  return new Set(
    concepts.flatMap((concept) =>
      extractMarkdownLinksOutsideCode(concept.body)
        .map((target) => resolveBundleLinkTarget(concept.path, target))
        .filter((path): path is string => path?.startsWith("concepts/") ?? false),
    ),
  );
}

function evaluateBlueprint(snapshot: BundleSnapshot, blueprint: WikiBlueprint, findings: WikiQualityFinding[]): void {
  for (const page of blueprint.pages) {
    if (!isConceptDocument(documentAt(snapshot, page.path))) {
      findings.push(finding("warning", "missing_blueprint_page", page.path, "Blueprint page has not been created."));
    }
  }
  const coveredTopics = new Set([
    ...blueprint.pages.map((page) => page.title),
    ...blueprint.backlog.map((item) => item.topic),
  ]);
  for (const topic of blueprint.organization.requiredTopics) {
    if (!coveredTopics.has(topic)) {
      findings.push(
        finding(
          "warning",
          "missing_required_topic",
          undefined,
          `Required topic '${topic}' is absent from Blueprint pages and backlog.`,
        ),
      );
    }
  }
  for (const relationship of blueprint.relationships) {
    const from = documentAt(snapshot, relationship.from);
    const to = documentAt(snapshot, relationship.to);
    const resolvedLinks =
      from === undefined
        ? []
        : extractMarkdownLinksOutsideCode(parseMarkdown(from.content).body).map((target) =>
            resolveBundleLinkTarget(relationship.from, target),
          );
    if (!isConceptDocument(from) || !isConceptDocument(to) || !resolvedLinks.includes(relationship.to)) {
      findings.push(
        finding(
          "warning",
          "missing_blueprint_relationship",
          relationship.from,
          `Blueprint relationship '${relationship.from}' -> '${relationship.to}' is unresolved.`,
        ),
      );
    }
  }
}

function addCatalogFindings(
  snapshot: BundleSnapshot,
  concepts: ReturnType<typeof readConcepts>,
  options: WikiEvaluationOptions,
  findings: WikiQualityFinding[],
): void {
  const catalog = options.organization?.catalog;
  if (catalog === undefined) {
    addUnconfiguredCatalogFindings(snapshot, findings);
    return;
  }
  addCatalogEntryPointFindings(snapshot, catalog.entryPointPath, findings);
  const entries = concepts
    .concat(readConcepts(snapshot).filter((document) => document.frontmatter.type === "Source Document"))
    .map((document) => ({
      path: document.path,
      title: typeof document.frontmatter.title === "string" ? document.frontmatter.title : titleFromPath(document.path),
      type: document.frontmatter.type,
    }));
  const reconciliation = reconcileCatalog(
    snapshot.documents,
    buildProgressiveIndexFiles(entries, {
      title: catalog.title,
      ...(catalog.description === undefined ? {} : { description: catalog.description }),
      ...(catalog.entryPointPath === undefined ? {} : { entryPointPath: catalog.entryPointPath }),
    }),
  );
  for (const path of reconciliation.conflicts) {
    findings.push(
      finding("warning", "unowned_catalog_conflict", path, "Catalog index is unowned and conflicts with SDK catalog."),
    );
  }
  for (const write of reconciliation.writes) {
    findings.push(
      finding(
        "warning",
        "catalog_drift",
        write.path,
        "SDK catalog is missing or differs from its deterministic projection.",
      ),
    );
  }
  for (const path of reconciliation.deletes) {
    findings.push(finding("warning", "catalog_drift", path, "Obsolete SDK catalog index remains present."));
  }
}

function addCatalogEntryPointFindings(
  snapshot: BundleSnapshot,
  entryPointPath: string | undefined,
  findings: WikiQualityFinding[],
): void {
  if (entryPointPath === undefined || isConceptDocument(documentAt(snapshot, entryPointPath))) return;
  findings.push(
    finding(
      "warning",
      "invalid_catalog_entry_point",
      entryPointPath,
      "Catalog entry point does not resolve to a concept document.",
    ),
  );
}

function addUnconfiguredCatalogFindings(snapshot: BundleSnapshot, findings: WikiQualityFinding[]): void {
  snapshot.documents
    .filter(
      (document) =>
        document.path.endsWith("/index.md") && document.path !== "index.md" && isSdkOwnedCatalog(document.content),
    )
    .forEach((document) => {
      findings.push(
        finding("warning", "catalog_drift", document.path, "SDK catalog policy no longer projects this owned index."),
      );
    });
}

function isConceptDocument(document: { content: string } | undefined): boolean {
  if (document === undefined) return false;
  const type = parseMarkdown(document.content).frontmatter.type;
  return typeof type === "string" && type.trim() !== "" && type !== "Source Document";
}

function compareFinding(left: WikiQualityFinding, right: WikiQualityFinding): number {
  return (
    left.severity.localeCompare(right.severity) ||
    left.code.localeCompare(right.code) ||
    (left.path ?? "").localeCompare(right.path ?? "") ||
    left.message.localeCompare(right.message)
  );
}
