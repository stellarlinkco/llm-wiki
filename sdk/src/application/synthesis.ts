import type { BundleDocument, BundleSnapshot, ChangeSet, WriteConceptOptions } from "../domain/types.js";
import { parseMarkdown, serializeMarkdown, toOkfFrontmatter } from "../domain/markdown.js";
import {
  collectGuardedUpdateFailures,
  collectSynthesizeGuardedUpdateFailures,
  mergeWriteConceptFrontmatter,
} from "./okf-write-guards.js";
import { synthesisWriteFrontmatter } from "./helpers.js";
import { documentAt, documentOutputPath } from "./bundle-documents.js";

export function collectSynthesisWrites(
  snapshot: BundleSnapshot,
  concepts: WriteConceptOptions[],
  changeSet: ChangeSet,
): BundleDocument[] {
  const writes: BundleDocument[] = [];
  for (const concept of concepts) {
    const write = collectSynthesisWrite(snapshot, concept, changeSet);
    if (write !== undefined) writes.push(write);
  }
  return writes;
}

function collectSynthesisWrite(
  snapshot: BundleSnapshot,
  concept: WriteConceptOptions,
  changeSet: ChangeSet,
): BundleDocument | undefined {
  const path = documentOutputPath(concept.path, "concepts");
  if (path === undefined) {
    changeSet.failed.push({
      path: concept.path,
      code: "invalid_document_path",
      error: "Concept path must be canonical concepts/*.md.",
    });
    return undefined;
  }

  const existing = documentAt(snapshot, path);
  const existingDocument = existing === undefined ? undefined : parseMarkdown(existing.content);
  const failures = synthesisFailures(existingDocument, concept);
  if (failures !== undefined) {
    changeSet.failed.push({ path, code: "guarded_update_rejected", error: `Guarded update rejected: ${failures}.` });
    return undefined;
  }

  const frontmatter = mergeWriteConceptFrontmatter(
    existingDocument === undefined
      ? { type: concept.type ?? "Concept" }
      : toOkfFrontmatter(existingDocument.frontmatter),
    {
      ...concept,
      frontmatter: synthesisWriteFrontmatter(existing !== undefined, concept),
      guardedUpdate: existing !== undefined,
    },
    new Date().toISOString(),
  );
  (existing === undefined ? changeSet.created : changeSet.updated).push(path);
  return { path, content: serializeMarkdown(frontmatter, concept.body) };
}

function synthesisFailures(
  existing: ReturnType<typeof parseMarkdown> | undefined,
  concept: WriteConceptOptions,
): string | undefined {
  const protectedKeys = collectSynthesizeGuardedUpdateFailures(existing?.frontmatter, concept);
  if (protectedKeys.length > 0) {
    return `frontmatter keys would change or be dropped: ${protectedKeys.join(", ")}`;
  }
  if (existing === undefined) return undefined;

  const frontmatter = mergeWriteConceptFrontmatter(
    toOkfFrontmatter(existing.frontmatter),
    {
      ...concept,
      frontmatter: synthesisWriteFrontmatter(true, concept),
      guardedUpdate: true,
    },
    new Date().toISOString(),
  );
  const guardFailures = collectGuardedUpdateFailures(existing.frontmatter, existing.body, frontmatter, concept.body, {
    ...concept,
    frontmatter: synthesisWriteFrontmatter(true, concept),
    guardedUpdate: true,
  });
  return guardFailures.length > 0 ? guardFailures.join("; ") : undefined;
}
