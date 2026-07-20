import { basename, posix } from "node:path";
import type { BundleSnapshot, ValidationFinding, ValidationReport } from "../domain/types.js";
import {
  extractMarkdownLinksOutsideCode,
  isExternalLink,
  normalizeBundleCitationPath,
  parseMarkdown,
  validateReservedFile,
} from "../domain/markdown.js";

function validateMarkdownDocument(
  relPath: string,
  parsed: ReturnType<typeof parseMarkdown>,
  errors: ValidationFinding[],
): void {
  const name = basename(relPath);
  if (name === "index.md" || name === "log.md") {
    if (parsed.frontmatterError !== undefined) {
      errors.push({ path: relPath, code: "malformed_frontmatter", message: parsed.frontmatterError });
    } else {
      validateReservedFile(parsed, relPath, errors);
    }
  } else if (!parsed.hasFrontmatter) {
    errors.push({
      path: relPath,
      code: "missing_frontmatter",
      message: "Concept document must start with YAML frontmatter.",
    });
  } else if (parsed.frontmatterError !== undefined) {
    errors.push({ path: relPath, code: "malformed_frontmatter", message: parsed.frontmatterError });
  } else if (typeof parsed.frontmatter.type !== "string" || parsed.frontmatter.type.trim() === "") {
    errors.push({
      path: relPath,
      code: "missing_type",
      message: "Concept document frontmatter must include a non-empty type field.",
    });
  }
}

export function validateBundleSnapshot(snapshot: BundleSnapshot): ValidationReport {
  const errors: ValidationFinding[] = [];
  const warnings: ValidationFinding[] = [];
  const paths = new Set(snapshot.documents.map((document) => document.path));
  for (const document of snapshot.documents) {
    const parsed = parseMarkdown(document.content);
    validateMarkdownDocument(document.path, parsed, errors);
    validateMarkdownLinksAgainstPaths(document.path, parsed, paths, errors, warnings);
  }
  return { valid: errors.length === 0, errors, warnings };
}

function validateMarkdownLinksAgainstPaths(
  relPath: string,
  parsed: ReturnType<typeof parseMarkdown>,
  paths: ReadonlySet<string>,
  errors: ValidationFinding[],
  warnings: ValidationFinding[],
): void {
  const importedUrlSource = sourceDocumentUsesUrl(parsed.frontmatter);
  for (const target of extractMarkdownLinksOutsideCode(parsed.body)) {
    if (isExternalLink(target) || target.startsWith("#")) continue;
    const targetRel = internalLinkTarget(relPath, target);
    if (targetRel === undefined) continue;
    if (targetRel.startsWith("..")) {
      errors.push({
        path: relPath,
        code: "link_outside_bundle",
        message: `Internal link escapes bundle root: ${target}`,
      });
    } else if (!paths.has(targetRel) && (!importedUrlSource || isCanonicalBundleTarget(target))) {
      warnings.push({ path: relPath, code: "broken_link", message: `Broken internal link: ${target}` });
    }
  }
}

function isCanonicalBundleTarget(target: string): boolean {
  return normalizeBundleCitationPath(target) !== undefined;
}

function sourceDocumentUsesUrl(frontmatter: Record<string, unknown>): boolean {
  const sourceUrl = typeof frontmatter.resource === "string" ? frontmatter.resource : frontmatter.source_path;
  return typeof sourceUrl === "string" && /^[a-z][a-z0-9+.-]*:\/\//i.test(sourceUrl);
}

function internalLinkTarget(relPath: string, target: string): string | undefined {
  const targetWithoutFragment = target.split("#", 1)[0] ?? "";
  if (targetWithoutFragment === "") return undefined;
  const normalizedTarget = targetWithoutFragment.replace(/\/+$/, "");
  if (normalizedTarget === "sources" || normalizedTarget === "concepts" || normalizedTarget === "references")
    return undefined;
  return normalizedTarget.startsWith("/")
    ? normalizedTarget.slice(1)
    : posix.join(posix.dirname(relPath), normalizedTarget);
}
