import type { BundleStore, SearchOptions } from "../domain/types.js";
import { tokenize } from "./search.js";

interface RevisionedProjection {
  revision: string;
}

export async function readActiveProjection<T>(store: BundleStore, path: string): Promise<T | undefined> {
  if (!(await store.projectionExists(path))) return undefined;
  return JSON.parse(await store.readProjection(path)) as T;
}

export async function activeSearchContext(
  store: BundleStore,
  path: string,
  query: string,
  options: SearchOptions,
): Promise<{ active: RevisionedProjection; queryTokens: string[]; limit: number } | undefined> {
  const queryTokens = tokenize(query);
  if (queryTokens.length === 0) return undefined;
  const active = await readActiveProjection<RevisionedProjection>(store, path);
  if (active === undefined) return undefined;
  return { active, queryTokens, limit: options.limit ?? 10 };
}

export async function activateCurrentProjection(
  store: BundleStore,
  path: string,
  value: unknown,
  revision: string,
  adapterName: string,
): Promise<void> {
  if (await store.activateProjection(path, JSON.stringify(value), revision)) return;
  throw new Error(`Cannot activate ${adapterName} generation for stale Bundle revision '${revision}'.`);
}
