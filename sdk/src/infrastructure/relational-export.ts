import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { prepareExportRoot, resolveConfinedPath, validateBundlePath } from "./bundle-path.js";

interface RelationalDocumentRow {
  path: string;
  content: string;
}

export function preflightCanonicalRows(rows: unknown[]): RelationalDocumentRow[] {
  return preflightRelationalRows(rows, "canonical");
}

export function preflightProjectionRows(rows: unknown[]): RelationalDocumentRow[] {
  return preflightRelationalRows(rows, "projection");
}

function preflightRelationalRows(rows: unknown[], namespace: "canonical" | "projection"): RelationalDocumentRow[] {
  return rows.map((row) => preflightRelationalRow(row, namespace));
}

function preflightRelationalRow(row: unknown, namespace: "canonical" | "projection"): RelationalDocumentRow {
  const values = relationalRowValues(row);
  const path = validateBundlePath(values.path);
  validateRelationalRowNamespace(path, namespace);
  return { path, content: values.content };
}

function relationalRowValues(row: unknown): { path: string; content: string } {
  if (typeof row !== "object" || row === null || !("path" in row) || !("content" in row)) {
    throw new Error("Corrupt relational BundleStore row: expected path and content strings.");
  }
  const values = row as Record<string, unknown>;
  if (typeof values.path !== "string" || typeof values.content !== "string") {
    throw new Error("Corrupt relational BundleStore row: expected path and content strings.");
  }
  return { path: values.path, content: values.content };
}

function validateRelationalRowNamespace(path: string, namespace: "canonical" | "projection"): void {
  if (namespace === "canonical") {
    validateCanonicalExportPath(path);
    return;
  }
  if (!path.startsWith(".llm-wiki/")) throw new Error(`Projection must be under .llm-wiki/: '${path}'.`);
}

function validateCanonicalExportPath(path: string): void {
  if (path.startsWith(".llm-wiki/")) throw new Error(`Projection path is not canonical: '${path}'.`);
  if (!path.endsWith(".md")) throw new Error(`Canonical Bundle documents must be Markdown: '${path}'.`);
}

export async function exportRelationalRows(absDestPath: string, rows: RelationalDocumentRow[]): Promise<string[]> {
  validateExportPaths(rows);
  const destinationRoot = await prepareExportRoot(absDestPath);
  const destinations = await Promise.all(
    rows.map(async (row) => ({ row, destination: await resolveConfinedPath(destinationRoot, row.path) })),
  );

  for (const { row, destination } of destinations) {
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, row.content, "utf8");
  }
  return rows.map((row) => row.path);
}

function validateExportPaths(rows: RelationalDocumentRow[]): void {
  const paths = new Set<string>();
  for (const row of rows) {
    if (paths.has(row.path)) throw new Error(`Duplicate relational export path: '${row.path}'.`);
    paths.add(row.path);
  }
  for (const path of paths) {
    const ancestor = [...paths].find((candidate) => path.startsWith(`${candidate}/`));
    if (ancestor !== undefined) {
      throw new Error(`Conflicting relational export paths: '${ancestor}' and '${path}'.`);
    }
  }
}
