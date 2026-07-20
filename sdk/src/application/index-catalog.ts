import { titleFromPath } from "../domain/markdown.js";

interface IndexCatalogEntry {
  path: string;
  title: string;
  type: string;
}

interface IndexCatalogOptions {
  title: string;
  description?: string;
  entryPointPath?: string;
}

const INDEX_FRONTMATTER = '---\nokf_version: "0.1"\n---\n\n';
export const SDK_CATALOG_MARKER = "<!-- llm-wiki-sdk:catalog -->";
const ROOT_AREAS = ["sources", "concepts", "references"] as const;

interface CatalogReconciliation {
  writes: { path: string; content: string }[];
  deletes: string[];
  conflicts: string[];
}

export function isSdkOwnedCatalog(content: string): boolean {
  return content.startsWith(`${INDEX_FRONTMATTER}${SDK_CATALOG_MARKER}\n\n`);
}

export function reconcileCatalog(
  existing: readonly { path: string; content: string }[],
  desired: ReadonlyMap<string, string>,
): CatalogReconciliation {
  const current = new Map(existing.map((document) => [document.path, document.content]));
  const writes: { path: string; content: string }[] = [];
  const conflicts: string[] = [];
  for (const [path, content] of desired) {
    const previous = current.get(path);
    if (previous === undefined || previous === content) {
      if (previous === undefined) writes.push({ path, content });
      continue;
    }
    if (isSdkOwnedCatalog(previous)) writes.push({ path, content });
    else conflicts.push(path);
  }
  const deletes = existing
    .filter((document) => document.path.endsWith("/index.md") && document.path !== "index.md")
    .filter((document) => !desired.has(document.path) && isSdkOwnedCatalog(document.content))
    .map((document) => document.path)
    .sort((left, right) => left.localeCompare(right));
  return {
    writes: writes.sort((left, right) => left.path.localeCompare(right.path)),
    deletes,
    conflicts: conflicts.sort((left, right) => left.localeCompare(right)),
  };
}

export function buildProgressiveIndexFiles(
  entries: IndexCatalogEntry[],
  options: IndexCatalogOptions,
): Map<string, string> {
  const sortedEntries = [...entries].sort((left, right) => left.path.localeCompare(right.path));
  const files = new Map<string, string>();
  const rootLines = [`# ${options.title}`, ""];
  if (options.description !== undefined) {
    rootLines.push(options.description, "");
  }
  if (options.entryPointPath !== undefined && sortedEntries.some((entry) => entry.path === options.entryPointPath)) {
    const entryPoint = sortedEntries.find((entry) => entry.path === options.entryPointPath);
    if (entryPoint !== undefined)
      rootLines.push(`## Start here`, "", `- [${entryPoint.title}](${entryPoint.path})`, "");
  }
  rootLines.push("## Browse", "");
  for (const area of ROOT_AREAS) {
    const areaEntries = sortedEntries.filter((entry) => entry.path.startsWith(`${area}/`));
    if (areaEntries.length === 0) {
      continue;
    }
    const subdirectoryCount = countImmediateSubdirectories(area, areaEntries);
    const summary =
      subdirectoryCount === 0
        ? documentCountLabel(areaEntries.length)
        : `${documentCountLabel(areaEntries.length)} in ${areaCountLabel(subdirectoryCount)}`;
    rootLines.push(`- [${capitalizeArea(area)}](${area}/index.md) — ${summary}`);
  }
  files.set("index.md", catalogDocument(rootLines));

  for (const area of ROOT_AREAS) {
    const areaEntries = sortedEntries.filter((entry) => entry.path.startsWith(`${area}/`));
    if (areaEntries.length === 0) {
      continue;
    }
    buildDirectoryIndexes(files, area, areaEntries);
  }

  return files;
}

function buildDirectoryIndexes(files: Map<string, string>, directory: string, entries: IndexCatalogEntry[]): void {
  const subdirectories = listImmediateSubdirectories(directory, entries);
  const documents = listImmediateDocuments(directory, entries);
  const lines = [`# ${capitalizeArea(directory.split("/").at(-1) ?? directory)}`];

  if (subdirectories.length > 0) {
    lines.push("", "## Subdirectories", "");
    for (const subdirectory of subdirectories) {
      const childDirectory = `${directory}/${subdirectory}`;
      const childEntries = entries.filter((entry) => entry.path.startsWith(`${childDirectory}/`));
      lines.push(
        `- [${capitalizeArea(subdirectory)}](${subdirectory}/index.md) — ${documentCountLabel(childEntries.length)}`,
      );
      buildDirectoryIndexes(files, childDirectory, childEntries);
    }
  }

  if (documents.length > 0) {
    lines.push("", "## Documents", "");
    for (const document of documents) {
      const linkTarget = document.path.slice(directory.length + 1);
      lines.push(`- [${document.title}](${linkTarget}) — ${document.type}`);
    }
  }

  files.set(`${directory}/index.md`, catalogDocument(lines));
}

function catalogDocument(lines: string[]): string {
  return `${INDEX_FRONTMATTER}${SDK_CATALOG_MARKER}\n\n${lines.join("\n").trimEnd()}\n`;
}

function listImmediateSubdirectories(directory: string, entries: IndexCatalogEntry[]): string[] {
  const subdirectories = new Set<string>();
  const prefix = `${directory}/`;
  for (const entry of entries) {
    if (!entry.path.startsWith(prefix)) {
      continue;
    }
    const remainder = entry.path.slice(prefix.length);
    const slashIndex = remainder.indexOf("/");
    if (slashIndex !== -1) {
      subdirectories.add(remainder.slice(0, slashIndex));
    }
  }
  return [...subdirectories].sort((left, right) => left.localeCompare(right));
}

function listImmediateDocuments(directory: string, entries: IndexCatalogEntry[]): IndexCatalogEntry[] {
  const prefix = `${directory}/`;
  return entries.filter((entry) => {
    if (!entry.path.startsWith(prefix)) {
      return false;
    }
    return !entry.path.slice(prefix.length).includes("/");
  });
}

function countImmediateSubdirectories(directory: string, entries: IndexCatalogEntry[]): number {
  return listImmediateSubdirectories(directory, entries).length;
}

function documentCountLabel(count: number): string {
  return `${String(count)} document${count === 1 ? "" : "s"}`;
}

function areaCountLabel(count: number): string {
  return `${String(count)} area${count === 1 ? "" : "s"}`;
}

function capitalizeArea(value: string): string {
  if (value === "") {
    return value;
  }
  return titleFromPath(value);
}
