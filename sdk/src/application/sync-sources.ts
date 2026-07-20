import type { BundleDocument, BundleSnapshot, ChangeSet, SourceParser, SyncSourcesOptions } from "../domain/types.js";
import { duplicateSourceIdentityFailure, invalidSourceIdentityFailure } from "./helpers.js";
import {
  findManagedSource,
  isIso8601Timestamp,
  listManagedSources,
  normalizeObservation,
  normalizeScope,
  prepareSourceWriteFromSnapshot,
  reviewWritesForSources,
  staleWritesForSources,
} from "./source-lifecycle.js";
import { hasDocument, uniqueWrites } from "./bundle-documents.js";

interface SourceSyncPlan {
  scope: string;
  writes: BundleDocument[];
  deletes: string[];
}

export function sourceSyncPrecondition(options: SyncSourcesOptions, changeSet: ChangeSet): string | undefined {
  const scope = normalizeScope(options.scope);
  if (scope === undefined) {
    changeSet.failed.push({
      path: options.scope,
      code: "invalid_source_scope",
      error: "Source scope must be non-empty and contain no control characters.",
    });
    return undefined;
  }
  return scope;
}

export async function planSourceSync(
  parser: SourceParser,
  snapshot: BundleSnapshot,
  options: SyncSourcesOptions,
  scope: string,
  changeSet: ChangeSet,
): Promise<SourceSyncPlan | undefined> {
  const observations = normalizeObservations(options.sources, scope, changeSet);
  const identities = collectSourceIdentities(observations, scope, changeSet);
  if (identities === undefined) return undefined;

  const writes = await collectSourceWrites(parser, snapshot, observations, scope, changeSet);
  if (writes === undefined) return undefined;
  const deletes = collectSourceDeletes(snapshot, scope, identities, changeSet, writes.failed);
  const documents = [
    ...writes.documents,
    ...reviewWritesForSources(snapshot, writes.changedSourcePaths, changeSet),
    ...(writes.failed ? [] : staleWritesForSources(snapshot, deletes, changeSet)),
  ];
  return { scope, writes: uniqueWrites(documents), deletes };
}

function normalizeObservations(
  sources: SyncSourcesOptions["sources"],
  scope: string,
  changeSet: ChangeSet,
): ReturnType<typeof normalizeObservation>[] {
  return sources.map((source) => {
    if (source.observedAt !== undefined && !isIso8601Timestamp(source.observedAt)) {
      changeSet.failed.push({
        path: source.identity,
        code: "invalid_observed_at",
        error: "Source observation time must be a finite ISO-8601 timestamp.",
      });
      return undefined;
    }
    return normalizeObservation(source, scope);
  });
}

function collectSourceIdentities(
  observations: ReturnType<typeof normalizeObservation>[],
  scope: string,
  changeSet: ChangeSet,
): Set<string> | undefined {
  const identities = new Set<string>();
  for (const observation of observations) {
    if (observation === undefined) {
      changeSet.failed.push(invalidSourceIdentityFailure(scope));
      continue;
    }
    if (identities.has(observation.sourceId)) {
      changeSet.failed.push(duplicateSourceIdentityFailure(scope, observation.identity));
      return undefined;
    }
    identities.add(observation.sourceId);
  }
  return identities;
}

async function collectSourceWrites(
  parser: SourceParser,
  snapshot: BundleSnapshot,
  observations: ReturnType<typeof normalizeObservation>[],
  scope: string,
  changeSet: ChangeSet,
): Promise<{ documents: BundleDocument[]; changedSourcePaths: string[]; failed: boolean } | undefined> {
  const documents: BundleDocument[] = [];
  const changedSourcePaths: string[] = [];
  const pendingPaths = new Set<string>();
  let failed = changeSet.failed.length > 0;
  for (const observation of observations) {
    if (observation === undefined) continue;
    const existing = findManagedSource(snapshot, scope, observation.sourceId);
    const prepared = await prepareSourceWriteFromSnapshot(
      parser,
      snapshot,
      { path: observation.input },
      {
        identity: observation.identity,
        metadata: observation.metadata,
        ...(observation.resource === undefined ? {} : { resource: observation.resource }),
      },
      existing?.path,
      changeSet,
      pendingPaths,
    );
    if (prepared === undefined) {
      failed = true;
    } else if (prepared.document === undefined) {
      changeSet.skipped.push(prepared.outputPath);
    } else {
      documents.push({ path: prepared.outputPath, content: prepared.document });
      if (prepared.materialChanged) changedSourcePaths.push(prepared.outputPath);
      pendingPaths.add(prepared.outputPath);
      (hasDocument(snapshot, prepared.outputPath) ? changeSet.updated : changeSet.created).push(prepared.outputPath);
    }
  }
  return { documents, changedSourcePaths, failed };
}

function collectSourceDeletes(
  snapshot: BundleSnapshot,
  scope: string,
  identities: Set<string>,
  changeSet: ChangeSet,
  failed: boolean,
): string[] {
  if (failed) return [];
  const removed = listManagedSources(snapshot, scope)
    .filter(
      (source) => typeof source.frontmatter.source_id === "string" && !identities.has(source.frontmatter.source_id),
    )
    .map((source) => source.path);
  changeSet.deleted.push(...removed);
  return removed;
}
